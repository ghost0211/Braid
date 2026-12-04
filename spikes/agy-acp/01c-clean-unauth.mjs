import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(OUT_DIR, { recursive: true });

/**
 * Strip inherited Antigravity / agy / Jetski host variables so the child behaves
 * like a standalone desktop-launched Braid process.
 */
export function makeCleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(AGY_|ANTIGRAVITY_|JETSKI_|GEMINI|GOOGLE_API|GOOGLE_APPLICATION|EFC_)/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return { ...env, ...extra };
}

function runCli(args, env, cwd, timeout = 20000) {
  const t0 = Date.now();
  try {
    const stdout = execFileSync('agy', args, {
      cwd,
      env,
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, status: 0, ms: Date.now() - t0, stdout, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: err.status ?? null,
      killed: Boolean(err.killed),
      ms: Date.now() - t0,
      stdout: err.stdout?.toString?.() ?? '',
      stderr: err.stderr?.toString?.() ?? '',
      message: err.message,
    };
  }
}

async function probeAcp(label, args, env, ws, doPrompt = false) {
  console.log(`\n--- ACP case: ${label} ---`);
  const recordPath = path.join(OUT_DIR, `probe-1c-${label}.jsonl`);
  const c = new AcpClient({
    args,
    cwd: ws,
    env,
    recordPath,
    onNotification: (msg) => console.log(`  [${label} notif] ${msg.method} (${msg.params?.update?.sessionUpdate ?? ''})`),
    onStderr: (line) => console.log(`  [${label} stderr] ${line}`),
  }).start();

  const res = { label, args };
  try {
    const t0 = Date.now();
    res.initialize = {
      ok: true,
      ms: Date.now() - t0,
      result: await c.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'braid-spike', version: '0.0.1' },
      }, 20000),
    };
    console.log(`  initialize OK (${res.initialize.ms}ms), authMethods=${res.initialize.result.authMethods?.map((a) => a.id).join(',')}`);

    try {
      const tList = Date.now();
      const lr = await c.request('session/list', { cwd: ws }, 15000);
      res.sessionList = { ok: true, ms: Date.now() - tList, count: lr?.sessions?.length ?? 0 };
      console.log(`  session/list OK (${res.sessionList.ms}ms, count=${res.sessionList.count})`);
    } catch (err) {
      res.sessionList = { ok: false, error: err.rpcError ?? err.message };
      console.log(`  session/list ERR:`, JSON.stringify(res.sessionList.error));
    }

    try {
      const tNew = Date.now();
      const nr = await c.request('session/new', { cwd: ws, mcpServers: [] }, 20000);
      res.sessionNew = {
        ok: true,
        ms: Date.now() - tNew,
        sessionId: nr.sessionId,
        currentModelId: nr.models?.currentModelId,
        currentModeId: nr.modes?.currentModeId,
        availableModelsCount: nr.models?.availableModels?.length ?? 0,
        configOptionsCount: nr.configOptions?.length ?? 0,
      };
      console.log(`  session/new OK (${res.sessionNew.ms}ms): sessionId=${nr.sessionId}`);

      if (doPrompt) {
        try {
          const tP = Date.now();
          const pr = await c.request('session/prompt', {
            sessionId: nr.sessionId,
            prompt: [{ type: 'text', text: 'Reply OK.' }],
          }, 20000);
          res.sessionPrompt = { ok: true, ms: Date.now() - tP, result: pr };
          console.log(`  session/prompt OK (${res.sessionPrompt.ms}ms)`);
        } catch (err) {
          res.sessionPrompt = { ok: false, error: err.rpcError ?? err.message };
          console.log(`  session/prompt ERR:`, JSON.stringify(res.sessionPrompt.error));
        }
      }
    } catch (err) {
      res.sessionNew = { ok: false, error: err.rpcError ?? err.message };
      console.log(`  session/new ERR:`, JSON.stringify(res.sessionNew.error));
    }
  } catch (err) {
    res.initialize = { ok: false, error: err.rpcError ?? err.message };
    console.log(`  initialize ERR:`, JSON.stringify(res.initialize.error));
  } finally {
    res.stderrLines = c.stderrLines;
    res.notifications = c.notifications.map((n) => ({ method: n.method, kind: n.params?.update?.sessionUpdate }));
    res.exitInfo = c.exitInfo;
    await c.close();
  }
  return res;
}

async function main() {
  const ws = createTempGitWorkspace('braid-spike-clean-ws-');
  const emptyGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-empty-gem-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-clean-home-'));
  fs.mkdirSync(path.join(fakeHome, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, 'AppData', 'Local'), { recursive: true });

  const cleanLoggedInEnv = makeCleanEnv();
  const drive = path.parse(fakeHome).root.replace(/\\$/, '');
  const homePath = fakeHome.slice(drive.length);
  const cleanUnauthEnv = makeCleanEnv({
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    HOMEDRIVE: drive,
    HOMEPATH: homePath,
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
  });

  const report = { cases: {}, cli: {} };

  try {
    // 1. Clean env + real user profile (standalone logged-in desktop simulation)
    report.cases.cleanLoggedIn = await probeAcp('clean-loggedin', ['acp'], cleanLoggedInEnv, ws, false);

    // 2. Clean env + --gemini-dir <emptyTemp> --app-data-dir braid-unauth-test (real USERPROFILE, empty gemini/app-data-dir)
    report.cases.cleanEmptyGeminiDir = await probeAcp(
      'clean-empty-geminidir',
      ['acp', '--gemini-dir', emptyGeminiDir, '--app-data-dir', 'braid-unauth-test'],
      cleanLoggedInEnv,
      ws,
      true
    );

    // 3. Clean env + fakeHome (completely empty Windows user profile)
    report.cases.cleanFakeHome = await probeAcp('clean-fakehome', ['acp'], cleanUnauthEnv, ws, true);

    // 4. Clean env CLI probes: logged-in vs unauth (fakeHome)
    console.log('\n--- CLI checks under cleanLoggedInEnv vs cleanUnauthEnv ---');
    report.cli.modelsLoggedIn = runCli(['models'], cleanLoggedInEnv, ws, 20000);
    console.log('agy models (clean logged-in): ok=', report.cli.modelsLoggedIn.ok, 'status=', report.cli.modelsLoggedIn.status, 'ms=', report.cli.modelsLoggedIn.ms);

    report.cli.modelsUnauth = runCli(['models'], cleanUnauthEnv, ws, 20000);
    console.log('agy models (clean unauth):', JSON.stringify(report.cli.modelsUnauth));

    report.cli.usageUnauth = runCli(['usage', '--json'], cleanUnauthEnv, ws, 20000);
    console.log('agy usage --json (clean unauth):', JSON.stringify(report.cli.usageUnauth));
  } finally {
    cleanupTempDir(ws);
    cleanupTempDir(emptyGeminiDir);
    cleanupTempDir(fakeHome);
  }

  const outPath = path.join(OUT_DIR, 'probe-1c-clean-auth-report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log('\nSaved:', outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
