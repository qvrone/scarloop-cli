// test helper (not a test file itself): the local browser runner ALONE, over its sealed stdio, with no CLI allow-list,
// no contract, no adapter and no host-side op filter. S3c and S8 use it to show what the runner itself refuses.
// Headless (the local runner always is), fixture pages only, cleaned up in `finally`.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
export const RAW_CHROMIUM = '/opt/homebrew/bin/chromium';

/** The Chromium main processes (not their children) whose profile is under `dir`. */
export function browsersUnder(dir) {
  const dirs = [dir];
  try { dirs.push(realpathSync(dir)); } catch { /* gone */ }
  const out = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return out.split('\n').map((r) => /^\s*(\d+)\s+(.*)$/.exec(r)).filter(Boolean)
    .filter((m) => Number(m[1]) !== process.pid && !m[2].includes(' --type=') && dirs.some((d) => m[2].includes(`--user-data-dir=${d}`)))
    .map((m) => Number(m[1]));
}

/** body({ req, host }): `req({op, …})` resolves with the runner's opened reply ({ id, ok, … }). */
export async function withRawRunner(body, { hosts = ['fixture.scarloop.test'], env = {} } = {}) {
  const host = await import(join(root, 'dist/browser-host.mjs'));
  const dir = mkdtempSync(join(tmpdir(), 'qv-raw-runner-'));
  const child = spawn(process.execPath, [join(root, 'dist/browser-runner.mjs'), '--fixtures'], {
    cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, TMPDIR: dir, SCARLOOP_RUNNER_MODE: 'local',
      SCARLOOP_ALLOWED_HOSTS: JSON.stringify(hosts), SCARLOOP_LIFETIME_MS: '300000',
      SCARLOOP_CHROMIUM: process.env.SCARLOOP_CHROMIUM ?? RAW_CHROMIUM, PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK: '1',
      ...env,
    },
  });
  child.stderr.resume();
  const key = host.newReplyKey();
  child.stdin.on('error', () => undefined);
  child.stdin.write(`${host.keyLine(key)}\n`);
  let seq = 0;
  let buf = '';
  let ready;
  const readyP = new Promise((r) => { ready = r; });
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(host.openLine(key, seq++, buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
      if (msg.ready === true) ready();
      else waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const req = (r) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(new Error(`runner did not answer ${r.op}`)), 30_000);
    waiting.set(n, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ id: n, ...r })}\n`);
  });
  try {
    let t;
    await Promise.race([readyP, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('the runner did not start')), 30_000); })]).finally(() => clearTimeout(t));
    await body({ req, host });
  } finally {
    try { child.stdin.end(); } catch { /* closed */ }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    for (const pid of browsersUnder(dir)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 300));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
