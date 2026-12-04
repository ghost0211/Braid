import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AcpClient, makeCleanEnv } from './acp-client.mjs';
import { createTempGitWorkspace, cleanupTempDir } from './workspace.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'spikes', 'agy-acp', 'output');

async function main() {
  const ws = createTempGitWorkspace('braid-spike-1d-ws-');
  const emptyGem = fs.mkdtempSync(path.join(os.tmpdir(), 'braid-spike-1d-gem-'));
  const logFile = path.join(OUT_DIR, 'probe-1d-unauth.log');

  const env = makeCleanEnv({
    ANTIGRAVITY_CREDENTIAL_SCOPE: 'braid-spike-unauth-scope-nonexistent',
  });

  const report = {};

  // Test 1: agy acp with isolated ANTIGRAVITY_CREDENTIAL_SCOPE + empty --gemini-dir
  const c = new AcpClient({
    args: ['acp', '--gemini-dir', emptyGem, '--app-data-dir', 'antigravity-cli', '--log-file', logFile],
    cwd: ws,
    env,
    recordPath: path.join(OUT_DIR, 'probe-1d-unauth-scope.jsonl'),
    onStderr: (line) => console.log('  [stderr]', line),
  }).start();

  try {
    report.initialize = await c.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'braid-spike', version: '0.0.1' },
    }, 20000);
    console.log('initialize OK, authMethods:', report.initialize.authMethods?.map((m) => m.id));

    try {
      const lr = await c.request('session/list', { cwd: ws }, 15000);
      report.sessionList = { ok: true, result: lr };
      console.log('session/list OK:', JSON.stringify(lr));
    } catch (err) {
      report.sessionList = { ok: false, error: err.rpcError ?? err.message };
      console.log('session/list ERR:', JSON.stringify(report.sessionList.error));
    }

    try {
      const nr = await c.request('session/new', { cwd: ws, mcpServers: [] }, 20000);
      report.sessionNew = { ok: true, sessionId: nr.sessionId, modelsCount: nr.models?.availableModels?.length };
      console.log('session/new OK:', JSON.stringify(report.sessionNew));
    } catch (err) {
      report.sessionNew = { ok: false, error: err.rpcError ?? err.message };
      console.log('session/new ERR:', JSON.stringify(report.sessionNew.error));
    }
  } finally {
    report.stderrLines = c.stderrLines;
    await c.close();
  }

  // Test 2: agy models with isolated scope
  const t0 = Date.now();
  try {
    const stdout = execFileSync('agy', ['models'], {
      cwd: ws,
      env,
      timeout: 15000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    report.agyModels = { ok: true, status: 0, ms: Date.now() - t0, lineCount: stdout.trim().split(/\r?\n/).length };
  } catch (err) {
    report.agyModels = {
      ok: false,
      status: err.status ?? null,
      ms: Date.now() - t0,
      stdout: err.stdout?.toString?.() ?? '',
      stderr: err.stderr?.toString?.() ?? '',
    };
  }
  console.log('agy models:', JSON.stringify(report.agyModels));

  // Test 3: agy usage --json with isolated scope
  const t1 = Date.now();
  try {
    const stdout = execFileSync('agy', ['usage', '--json'], {
      cwd: ws,
      env,
      timeout: 15000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    report.agyUsage = { ok: true, status: 0, ms: Date.now() - t1, stdoutPreview: stdout.slice(0, 200) };
  } catch (err) {
    report.agyUsage = {
      ok: false,
      status: err.status ?? null,
      ms: Date.now() - t1,
      stdout: err.stdout?.toString?.() ?? '',
      stderr: err.stderr?.toString?.() ?? '',
    };
  }
  console.log('agy usage --json:', JSON.stringify(report.agyUsage));

  cleanupTempDir(ws);
  cleanupTempDir(emptyGem);
  fs.writeFileSync(path.join(OUT_DIR, 'probe-1d-unauth-report.json'), JSON.stringify(report, null, 2), 'utf8');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
