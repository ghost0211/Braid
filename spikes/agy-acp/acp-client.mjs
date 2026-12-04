import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

/**
 * Minimal ACP JSON-RPC 2.0 client over stdio for agy acp reconnaissance.
 * Records every sent/received JSON-RPC message as:
 *   {"dir":"out|in","ts":<epoch_ms>,"msg":<json>}
 */
export class AcpClient {
  constructor(options = {}) {
    this.command = options.command ?? 'agy';
    this.args = options.args ?? ['acp'];
    this.cwd = options.cwd ?? process.cwd();
    this.env = options.env ?? process.env;
    this.recordPath = options.recordPath ?? null;
    this.onNotification = options.onNotification ?? null;
    this.onRequest = options.onRequest ?? null;
    this.onStderr = options.onStderr ?? null;
    this.onNonJsonStdout = options.onNonJsonStdout ?? null;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.nonJsonStdoutLines = [];
    this.incomingRequests = [];
    this.notifications = [];
    this.exitInfo = null;
    this.exitPromise = null;
    this.recordStream = null;
  }

  start() {
    if (this.recordPath) {
      fs.mkdirSync(path.dirname(this.recordPath), { recursive: true });
      this.recordStream = fs.createWriteStream(this.recordPath, { flags: 'w', encoding: 'utf8' });
    }

    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.exitPromise = new Promise((resolve) => {
      this.proc.on('exit', (code, signal) => {
        this.exitInfo = { code, signal, ts: Date.now() };
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`Process exited (code=${code}, signal=${signal}) while awaiting response for id=${id} (${entry.method})`));
        }
        this.pending.clear();
        resolve(this.exitInfo);
      });
      this.proc.on('error', (err) => {
        this.exitInfo = { error: err.message, ts: Date.now() };
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(err);
        }
        this.pending.clear();
        resolve(this.exitInfo);
      });
    });

    const rlOut = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    rlOut.on('line', (line) => this._handleStdoutLine(line));

    const rlErr = readline.createInterface({ input: this.proc.stderr, crlfDelay: Infinity });
    rlErr.on('line', (line) => {
      const entry = { ts: Date.now(), text: line };
      this.stderrLines.push(entry);
      if (this.onStderr) this.onStderr(line, entry);
    });

    return this;
  }

  _record(dir, msg) {
    if (this.recordStream) {
      this.recordStream.write(JSON.stringify({ dir, ts: Date.now(), msg }) + '\n');
    }
  }

  _sendRaw(msg) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('ACP process stdin is not writable');
    }
    this._record('out', msg);
    this.proc.stdin.write(JSON.stringify(msg) + '\n', 'utf8');
  }

  request(method, params = {}, timeoutMs = 120000) {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request timed out after ${timeoutMs}ms: ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendRaw(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    const msg = { jsonrpc: '2.0', method, params };
    this._sendRaw(msg);
  }

  replyResult(id, result) {
    this._sendRaw({ jsonrpc: '2.0', id, result });
  }

  replyError(id, code, message, data) {
    const error = data !== undefined ? { code, message, data } : { code, message };
    this._sendRaw({ jsonrpc: '2.0', id, error });
  }

  async _handleStdoutLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      const entry = { ts: Date.now(), text: line, error: err.message };
      this.nonJsonStdoutLines.push(entry);
      if (this.onNonJsonStdout) this.onNonJsonStdout(line, entry);
      return;
    }

    this._record('in', msg);

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
    const hasMethod = typeof msg.method === 'string';

    // Response to our request
    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined) {
          const e = new Error(`RPC error ${msg.error.code}: ${msg.error.message}`);
          e.rpcError = msg.error;
          e.raw = msg;
          entry.reject(e);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // Request from agent to client
    if (hasId && hasMethod) {
      const reqInfo = { ts: Date.now(), id: msg.id, method: msg.method, params: msg.params };
      this.incomingRequests.push(reqInfo);
      if (this.onRequest) {
        try {
          const handled = await this.onRequest(msg, this);
          if (handled === true) return;
        } catch (err) {
          this.replyError(msg.id, -32603, `Client handler error: ${err.message}`);
          return;
        }
      }
      // Default: method not found (e.g., if agent calls fs/* or terminal/* without advertised capabilities)
      this.replyError(msg.id, -32601, `Method not found: ${msg.method}`);
      return;
    }

    // Notification from agent
    if (!hasId && hasMethod) {
      const notifInfo = { ts: Date.now(), method: msg.method, params: msg.params };
      this.notifications.push(notifInfo);
      if (this.onNotification) {
        this.onNotification(msg, this);
      }
    }
  }

  async close(waitMs = 3000) {
    if (this.proc && this.exitInfo === null) {
      try {
        this.proc.stdin.end();
      } catch {}
      const exited = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), waitMs)),
      ]);
      if (!exited && this.proc && this.exitInfo === null) {
        // Kill process tree on Windows to avoid leaked workers
        try {
          execFileSync('taskkill', ['/PID', String(this.proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          try {
            this.proc.kill('SIGKILL');
          } catch {}
        }
        await Promise.race([
          this.exitPromise,
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
    }
    if (this.recordStream) {
      await new Promise((resolve) => this.recordStream.end(resolve));
      this.recordStream = null;
    }
  }
}

/**
 * Inspect a process and all its descendants on Windows via PowerShell CIM.
 */
export function getProcessTreeStats(rootPid) {
  const psScript = `
$rootPid = ${Number(rootPid)}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, PrivatePageCount
$byParent = @{}
foreach ($p in $all) {
  $ppid = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = @() }
  $byParent[$ppid] += $p
}
$result = @()
$queue = [System.Collections.Generic.Queue[int]]::new()
$queue.Enqueue($rootPid)
$seen = @{}
while ($queue.Count -gt 0) {
  $pidNow = $queue.Dequeue()
  if ($seen.ContainsKey($pidNow)) { continue }
  $seen[$pidNow] = $true
  $proc = $all | Where-Object { $_.ProcessId -eq $pidNow } | Select-Object -First 1
  if ($null -ne $proc) {
    $gp = Get-Process -Id $pidNow -ErrorAction SilentlyContinue
    $ws = if ($gp) { $gp.WorkingSet64 } else { [int64]$proc.WorkingSetSize }
    $pm = if ($gp) { $gp.PrivateMemorySize64 } else { [int64]$proc.PrivatePageCount }
    $result += [PSCustomObject]@{
      pid = [int]$proc.ProcessId
      ppid = [int]$proc.ParentProcessId
      name = $proc.Name
      workingSetMB = [math]::Round($ws / 1MB, 2)
      privateMB = [math]::Round($pm / 1MB, 2)
      workingSetBytes = $ws
      privateBytes = $pm
      commandLine = $proc.CommandLine
    }
  }
  if ($byParent.ContainsKey($pidNow)) {
    foreach ($child in $byParent[$pidNow]) {
      $queue.Enqueue([int]$child.ProcessId)
    }
  }
}
$result | ConvertTo-Json -Compress -Depth 4
`;
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
