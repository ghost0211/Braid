import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient, sleep } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');
fs.mkdirSync(OUT_DIR, { recursive: true });

function saveJson(name, data) {
  const p = path.join(OUT_DIR, name);
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  return p;
}

async function testLoggedInHandshakeAndSession() {
  console.log('\n=== [1A] Logged-in initialize, session/new, config/mode/model APIs, session/load ===');
  const ws = createTempGitWorkspace('braid-spike-1a-');
  const recordPath = path.join(OUT_DIR, 'probe-1a-loggedin.jsonl');
  const report = { workspace: ws };

  const client = new AcpClient({
    args: ['acp'],
    cwd: ws,
    recordPath,
    onNotification: (msg) => {
      const kind = msg.params?.update?.sessionUpdate ?? msg.method;
      console.log(`  [notif] ${msg.method} (${kind})`);
    },
    onRequest: (msg) => {
      console.log(`  [agent->client req] ${msg.method} id=${msg.id}`);
      return false;
    },
  }).start();

  try {
    // 1. initialize with minimal clientCapabilities (no fs, no terminal)
    const initRes = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'braid-spike', version: '0.0.1' },
    }, 30000);
    report.initialize = initRes;
    console.log('initialize result:', JSON.stringify(initRes, null, 2));

    // 2. session/new
    const newRes = await client.request('session/new', {
      cwd: ws,
      mcpServers: [],
    }, 30000);
    report.sessionNew = newRes;
    console.log('session/new result:', JSON.stringify(newRes, null, 2));

    // Wait briefly to see if agy pushes async notifications right after session/new (e.g. available_commands_update)
    await sleep(2000);
    report.postNewNotifications = client.notifications.slice();

    const sessionId = newRes.sessionId;

    // 3. Probe mode/model/config mutation methods
    report.probes = {};

    // Probe session/set_mode if modes returned
    const modes = newRes.modes?.availableModes ?? [];
    if (modes.length > 0) {
      const targetMode = modes.find((m) => m.id !== newRes.modes.currentModeId) ?? modes[0];
      try {
        const res = await client.request('session/set_mode', {
          sessionId,
          modeId: targetMode.id,
        }, 15000);
        report.probes.setMode = { ok: true, modeId: targetMode.id, result: res };
        console.log(`session/set_mode (${targetMode.id}) OK:`, JSON.stringify(res));
      } catch (err) {
        report.probes.setMode = { ok: false, modeId: targetMode.id, error: err.rpcError ?? err.message };
        console.log(`session/set_mode (${targetMode.id}) ERR:`, err.message);
      }
    } else {
      // Still test session/set_mode with "plan" just to see response
      try {
        const res = await client.request('session/set_mode', { sessionId, modeId: 'plan' }, 15000);
        report.probes.setMode = { ok: true, modeId: 'plan', result: res };
      } catch (err) {
        report.probes.setMode = { ok: false, modeId: 'plan', error: err.rpcError ?? err.message };
      }
    }

    // Probe session/set_model (ACP unstable model API)
    const models = newRes.models?.availableModels ?? [];
    const targetModelId =
      models.find((m) => String(m.modelId).includes('hydrogen-low'))?.modelId ??
      models.find((m) => String(m.modelId).includes('carbon-low'))?.modelId ??
      models[0]?.modelId ??
      'gemini-4-hydrogen-low';

    try {
      const res = await client.request('session/set_model', {
        sessionId,
        modelId: targetModelId,
      }, 15000);
      report.probes.setModel = { ok: true, modelId: targetModelId, result: res };
      console.log(`session/set_model (${targetModelId}) OK:`, JSON.stringify(res));
    } catch (err) {
      report.probes.setModel = { ok: false, modelId: targetModelId, error: err.rpcError ?? err.message };
      console.log(`session/set_model (${targetModelId}) ERR:`, err.message);
    }

    // Probe session/set_config_option (ACP standard configOptions API)
    const configOptions = newRes.configOptions ?? [];
    report.probes.configOptionsFound = configOptions;
    if (configOptions.length > 0) {
      report.probes.setConfigOptionResults = [];
      for (const opt of configOptions) {
        const values = opt.options ?? [];
        const flatOpts = values.flatMap((v) => (v.options ? v.options : [v]));
        const nextVal = flatOpts.find((v) => v.value !== opt.currentValue)?.value ?? flatOpts[0]?.value;
        if (nextVal !== undefined) {
          try {
            const res = await client.request('session/set_config_option', {
              sessionId,
              configId: opt.id,
              value: nextVal,
            }, 15000);
            report.probes.setConfigOptionResults.push({ ok: true, configId: opt.id, value: nextVal, result: res });
            console.log(`session/set_config_option (${opt.id}=${nextVal}) OK`);
          } catch (err) {
            report.probes.setConfigOptionResults.push({ ok: false, configId: opt.id, value: nextVal, error: err.rpcError ?? err.message });
            console.log(`session/set_config_option (${opt.id}=${nextVal}) ERR:`, err.message);
          }
        }
      }
    }

    await sleep(1000);
    report.allNotificationsBeforePrompt = client.notifications.slice();

    // 4. Send 1 tiny prompt so session has real history, then test session/load (same process & fresh process)
    // First switch back to a cheap model and default/ask mode if changed
    if (report.probes.setModel?.ok) {
      try {
        await client.request('session/set_model', { sessionId, modelId: targetModelId }, 15000);
      } catch {}
    }

    const promptRes = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Reply with exactly the word OK and nothing else.' }],
    }, 60000);
    report.firstPromptResult = promptRes;
    console.log('first prompt result:', JSON.stringify(promptRes));

    // 5a. Test session/load in the SAME process
    const notifCountBeforeSameLoad = client.notifications.length;
    try {
      const loadSame = await client.request('session/load', {
        sessionId,
        cwd: ws,
        mcpServers: [],
      }, 30000);
      await sleep(1000);
      report.sessionLoadSameProcess = {
        ok: true,
        result: loadSame,
        replayedNotifications: client.notifications.slice(notifCountBeforeSameLoad),
      };
      console.log('session/load (same process) OK:', JSON.stringify(loadSame), 'replayed:', report.sessionLoadSameProcess.replayedNotifications.length);
    } catch (err) {
      report.sessionLoadSameProcess = { ok: false, error: err.rpcError ?? err.message };
      console.log('session/load (same process) ERR:', err.message);
    }

    report.stderrLines = client.stderrLines;
    report.nonJsonStdoutLines = client.nonJsonStdoutLines;
    report.incomingRequests = client.incomingRequests;

    await client.close();

    // 5b. Test session/load in a FRESH agy acp process (simulating Braid reconnect after idle reclaim)
    console.log('\n--- Testing session/load in a FRESH process ---');
    const recordPathFresh = path.join(OUT_DIR, 'probe-1a-fresh-load.jsonl');
    const client2 = new AcpClient({
      args: ['acp'],
      cwd: ws,
      recordPath: recordPathFresh,
      onNotification: (msg) => {
        const kind = msg.params?.update?.sessionUpdate ?? msg.method;
        console.log(`  [fresh notif] ${msg.method} (${kind})`);
      },
    }).start();

    try {
      await client2.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'braid-spike', version: '0.0.1' },
      }, 30000);
      const loadFresh = await client2.request('session/load', {
        sessionId,
        cwd: ws,
        mcpServers: [],
      }, 30000);
      await sleep(1500);
      report.sessionLoadFreshProcess = {
        ok: true,
        result: loadFresh,
        replayedNotifications: client2.notifications.slice(),
      };
      console.log('session/load (fresh process) OK:', JSON.stringify(loadFresh), 'replayed:', client2.notifications.length);
    } catch (err) {
      report.sessionLoadFreshProcess = {
        ok: false,
        error: err.rpcError ?? err.message,
        replayedNotifications: client2.notifications.slice(),
      };
      console.log('session/load (fresh process) ERR:', err.message);
    } finally {
      report.freshProcessStderr = client2.stderrLines;
      await client2.close();
    }
  } finally {
    await client.close();
    cleanupTempDir(ws);
  }

  saveJson('probe-1a-report.json', report);
  return report;
}

async function testUnauthenticatedBehavior() {
  console.log('\n=== [1B] Unauthenticated behavior via empty --app-data-dir ===');
  const ws = createTempGitWorkspace('braid-spike-1b-ws-');
  const emptyAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-empty-appdata-'));
  const emptyGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-empty-gemini-'));
  const report = { emptyAppData, emptyGeminiDir, tests: {} };

  async function runAuthCase(label, args) {
    console.log(`\n--- Auth case: ${label} (args=${JSON.stringify(args)}) ---`);
    const recordPath = path.join(OUT_DIR, `probe-1b-${label}.jsonl`);
    const c = new AcpClient({
      args,
      cwd: ws,
      recordPath,
      onNotification: (msg) => console.log(`  [${label} notif] ${msg.method}`),
      onStderr: (line) => console.log(`  [${label} stderr] ${line}`),
    }).start();

    const caseResult = { args };
    try {
      const initRes = await c.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'braid-spike', version: '0.0.1' },
      }, 20000);
      caseResult.initialize = { ok: true, result: initRes };
      console.log(`  initialize OK, authMethods=${JSON.stringify(initRes.authMethods)}`);

      try {
        const sessRes = await c.request('session/new', { cwd: ws, mcpServers: [] }, 20000);
        caseResult.sessionNew = { ok: true, result: sessRes };
        console.log(`  session/new OK: sessionId=${sessRes.sessionId}`);

        // Also try a tiny prompt if session/new succeeded (to see if auth fails at prompt time!)
        try {
          const pRes = await c.request('session/prompt', {
            sessionId: sessRes.sessionId,
            prompt: [{ type: 'text', text: 'hi' }],
          }, 20000);
          caseResult.sessionPrompt = { ok: true, result: pRes };
          console.log(`  session/prompt OK`);
        } catch (err) {
          caseResult.sessionPrompt = { ok: false, error: err.rpcError ?? err.message };
          console.log(`  session/prompt ERR:`, err.message);
        }
      } catch (err) {
        caseResult.sessionNew = { ok: false, error: err.rpcError ?? err.message };
        console.log(`  session/new ERR:`, err.message);
      }
    } catch (err) {
      caseResult.initialize = { ok: false, error: err.rpcError ?? err.message };
      console.log(`  initialize ERR:`, err.message);
    } finally {
      caseResult.stderrLines = c.stderrLines;
      caseResult.nonJsonStdoutLines = c.nonJsonStdoutLines;
      caseResult.notifications = c.notifications;
      caseResult.exitInfo = c.exitInfo;
      await c.close();
    }
    return caseResult;
  }

  try {
    // Case 1: Only --app-data-dir pointing to empty temp dir
    report.tests.onlyAppDataDir = await runAuthCase('only-appdata', ['acp', '--app-data-dir', emptyAppData]);

    // Case 2: Both --app-data-dir and --gemini-dir pointing to empty temp dirs
    report.tests.appDataAndGeminiDir = await runAuthCase('appdata-and-gemini', [
      'acp',
      '--app-data-dir', emptyAppData,
      '--gemini-dir', emptyGeminiDir,
    ]);

    // Case 3: Check what agy acp CLI flags reject (--model, --mode, --effort)
    report.tests.unsupportedCliFlags = {};
    for (const flagArgs of [
      ['acp', '--model', 'gemini-4-hydrogen-low'],
      ['acp', '--mode', 'accept-edits'],
      ['acp', '--effort', 'low'],
    ]) {
      try {
        const out = execFileSync('agy', flagArgs, {
          cwd: ws,
          timeout: 5000,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
        });
        report.tests.unsupportedCliFlags[flagArgs.join(' ')] = { exited: true, code: 0, stdout: out };
      } catch (err) {
        report.tests.unsupportedCliFlags[flagArgs.join(' ')] = {
          exited: !err.killed,
          killedByTimeout: Boolean(err.killed),
          status: err.status,
          stdout: err.stdout?.toString?.() ?? '',
          stderr: err.stderr?.toString?.() ?? '',
        };
      }
    }
  } finally {
    cleanupTempDir(ws);
    cleanupTempDir(emptyAppData);
    cleanupTempDir(emptyGeminiDir);
  }

  saveJson('probe-1b-auth-report.json', report);
  return report;
}

async function main() {
  const r1 = await testLoggedInHandshakeAndSession();
  const r2 = await testUnauthenticatedBehavior();
  console.log('\nDone! Reports saved to spikes/agy-acp/output/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
