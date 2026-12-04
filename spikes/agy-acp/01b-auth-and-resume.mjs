import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient, sleep } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(OUT_DIR, { recursive: true });

function runCli(args, env, cwd, timeout = 15000) {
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

async function testUnauthAcp(label, args, env, ws) {
  console.log(`\n--- Unauth ACP case: ${label} ---`);
  const recordPath = path.join(OUT_DIR, `probe-1b2-${label}.jsonl`);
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
      result: await c.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'braid-spike', version: '0.0.1' },
      }, 20000),
      ms: Date.now() - t0,
    };
    console.log(`  initialize OK (${res.initialize.ms}ms), authMethods count=${res.initialize.result.authMethods?.length}`);

    // Probe session/list first (lightweight check?)
    try {
      const tList = Date.now();
      const listRes = await c.request('session/list', { cwd: ws }, 15000);
      res.sessionList = { ok: true, ms: Date.now() - tList, result: listRes };
      console.log(`  session/list OK (${res.sessionList.ms}ms)`);
    } catch (err) {
      res.sessionList = { ok: false, error: err.rpcError ?? err.message };
      console.log(`  session/list ERR:`, JSON.stringify(res.sessionList.error));
    }

    // Probe session/new
    try {
      const tNew = Date.now();
      const newRes = await c.request('session/new', { cwd: ws, mcpServers: [] }, 20000);
      res.sessionNew = { ok: true, ms: Date.now() - tNew, result: newRes };
      console.log(`  session/new OK (${res.sessionNew.ms}ms): sessionId=${newRes.sessionId}`);

      // If session/new succeeded unexpectedly, test a tiny prompt to see if auth error happens on prompt
      try {
        const tP = Date.now();
        const pRes = await c.request('session/prompt', {
          sessionId: newRes.sessionId,
          prompt: [{ type: 'text', text: 'hi' }],
        }, 20000);
        res.sessionPrompt = { ok: true, ms: Date.now() - tP, result: pRes };
        console.log(`  session/prompt OK`);
      } catch (err) {
        res.sessionPrompt = { ok: false, error: err.rpcError ?? err.message };
        console.log(`  session/prompt ERR:`, JSON.stringify(res.sessionPrompt.error));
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
    res.notifications = c.notifications;
    res.exitInfo = c.exitInfo;
    await c.close();
  }
  return res;
}

async function testSessionResumeAndOrchestratorConfig() {
  console.log('\n=== [1C] Testing session/resume vs session/load, session/list, session/close, orchestrator config ===');
  const ws = createTempGitWorkspace('braid-spike-1c-');
  const out = { workspace: ws };

  const c1 = new AcpClient({
    args: ['acp'],
    cwd: ws,
    recordPath: path.join(OUT_DIR, 'probe-1c-part1.jsonl'),
  }).start();

  let sessionId;
  try {
    await c1.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'braid-spike', version: '0.0.1' },
    }, 30000);
    const sNew = await c1.request('session/new', { cwd: ws, mcpServers: [] }, 30000);
    sessionId = sNew.sessionId;
    out.sessionId = sessionId;

    // Test selecting a model without effort (gemini-pro-orchestrator) via set_config_option
    const orchCfg = await c1.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: 'gemini-pro-orchestrator',
    }, 15000);
    out.orchestratorConfigOptions = orchCfg;
    console.log('After setting model=gemini-pro-orchestrator, configOptions ids:', orchCfg.configOptions?.map((x) => `${x.id}=${x.currentValue}(${x.options?.length})`));

    // Switch to cheap model gemini-4-hydrogen + low
    await c1.request('session/set_model', { sessionId, modelId: 'gemini-4-hydrogen-low' }, 15000);

    // Run 1 tiny prompt
    out.prompt1 = await c1.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Remember the code word BANANA. Reply only: STORED.' }],
    }, 60000);
    console.log('prompt1 result:', JSON.stringify(out.prompt1));

    // Check session/list
    try {
      out.sessionList = { ok: true, result: await c1.request('session/list', { cwd: ws }, 15000) };
      console.log('session/list count:', out.sessionList.result?.sessions?.length);
    } catch (err) {
      out.sessionList = { ok: false, error: err.rpcError ?? err.message };
    }

    // Check session/close
    try {
      out.sessionClose = { ok: true, result: await c1.request('session/close', { sessionId }, 15000) };
      console.log('session/close OK:', JSON.stringify(out.sessionClose.result));
    } catch (err) {
      out.sessionClose = { ok: false, error: err.rpcError ?? err.message };
    }
  } finally {
    await c1.close();
  }

  // Now open a FRESH process and test session/resume!
  const c2 = new AcpClient({
    args: ['acp'],
    cwd: ws,
    recordPath: path.join(OUT_DIR, 'probe-1c-resume.jsonl'),
    onNotification: (msg) => {
      console.log(`  [resume notif] ${msg.method} (${msg.params?.update?.sessionUpdate ?? ''})`);
    },
  }).start();

  try {
    await c2.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'braid-spike', version: '0.0.1' },
    }, 30000);

    try {
      const resumeRes = await c2.request('session/resume', {
        sessionId,
        cwd: ws,
        mcpServers: [],
      }, 30000);
      await sleep(1000);
      out.sessionResumeFresh = {
        ok: true,
        result: resumeRes,
        replayedNotifications: c2.notifications.slice(),
      };
      console.log('session/resume (fresh) OK! replayed notifications:', c2.notifications.map((n) => n.params?.update?.sessionUpdate));

      // Verify context is genuinely preserved
      await c2.request('session/set_model', { sessionId, modelId: 'gemini-4-hydrogen-low' }, 15000);
      const beforeP2 = c2.notifications.length;
      const p2 = await c2.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'What was the code word? Reply with just that one word.' }],
      }, 60000);
      out.prompt2AfterResume = {
        result: p2,
        updates: c2.notifications.slice(beforeP2).map((n) => n.params?.update),
      };
      console.log('prompt2AfterResume result:', JSON.stringify(p2));
    } catch (err) {
      out.sessionResumeFresh = {
        ok: false,
        error: err.rpcError ?? err.message,
        replayedNotifications: c2.notifications.slice(),
      };
      console.log('session/resume (fresh) ERR:', err.message);
    }
  } finally {
    await c2.close();
    cleanupTempDir(ws);
  }
  return out;
}

async function main() {
  const ws = createTempGitWorkspace('braid-spike-unauth-ws-');
  const emptyGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-empty-gemini-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-fake-home-'));
  fs.mkdirSync(path.join(fakeHome, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, 'AppData', 'Local'), { recursive: true });

  const isolatedEnv = {
    ...process.env,
    USERPROFILE: fakeHome,
    HOME: fakeHome,
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    // Make sure agy binary is still found via PATH (which already has real LocalAppData\agy\bin or absolute path)
  };
  // Strip any API key env vars if present in isolatedEnv just in case
  for (const k of Object.keys(isolatedEnv)) {
    if (/GEMINI|GOOGLE_API|GOOGLE_APPLICATION|ANTIGRAVITY_API/i.test(k)) {
      delete isolatedEnv[k];
    }
  }

  const report = {
    emptyGeminiDir,
    fakeHome,
    unauthTests: {},
    cliUnauthTests: {},
  };

  try {
    // 1. --gemini-dir <emptyTemp> --app-data-dir antigravity-cli (using real env, testing CLI flags)
    report.unauthTests.geminiDirPlusRelAppData = await testUnauthAcp(
      'gemini-dir-rel-appdata',
      ['acp', '--gemini-dir', emptyGeminiDir, '--app-data-dir', 'antigravity-cli'],
      process.env,
      ws
    );

    // 2. Isolated USERPROFILE/HOME/APPDATA/LOCALAPPDATA with default agy acp
    report.unauthTests.isolatedHome = await testUnauthAcp(
      'isolated-home',
      ['acp'],
      isolatedEnv,
      ws
    );

    // 3. Test CLI commands (`agy models`, `agy usage --json`) under isolatedHome (unauth)
    console.log('\n--- Testing CLI commands under isolatedHome (unauth) ---');
    report.cliUnauthTests.agyModelsIsolated = runCli(['models'], isolatedEnv, ws, 20000);
    console.log('agy models (unauth):', JSON.stringify(report.cliUnauthTests.agyModelsIsolated));

    report.cliUnauthTests.agyUsageIsolated = runCli(['usage', '--json'], isolatedEnv, ws, 20000);
    console.log('agy usage --json (unauth):', JSON.stringify(report.cliUnauthTests.agyUsageIsolated));

    // Also test logged-in `agy usage --json` once for comparison (no mutation)
    report.cliLoggedInUsage = runCli(['usage', '--json'], process.env, ws, 20000);
    console.log('agy usage --json (logged in): status=', report.cliLoggedInUsage.status, 'ms=', report.cliLoggedInUsage.ms);
  } finally {
    cleanupTempDir(ws);
    cleanupTempDir(emptyGeminiDir);
    cleanupTempDir(fakeHome);
  }

  report.resumeAndOrchestrator = await testSessionResumeAndOrchestratorConfig();

  const outPath = path.join(OUT_DIR, 'probe-1b2-auth-resume-report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log('\nSaved:', outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
