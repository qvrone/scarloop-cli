import { spawn, execFileSync } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeystore, KeystoreError, MAX_VALUE_BYTES } from './keystore.mjs';
import { prettyMode } from './ui.mjs';
import { readVersion } from './version.mjs';
import { readMachineId } from './install-proof.mjs';

export function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function which(name, pathEnv = process.env.PATH || '') {
  return pathEnv.split(delimiter).filter(Boolean).some((dir) => isExecutable(join(dir, name)));
}

// exec(file, args, {input, timeoutMs}) -> {code, stdout}. Stderr is discarded
// so a keychain tool's message can never reach our output.
export function exec(file, args, { input = '', timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, stdout }); });
    // A keychain tool may exit before reading stdin; that EPIPE is not our error.
    // Its exit code is what the caller reads.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Reads at most maxBytes + 1 bytes (the +1 allows one trailing newline), then
// refuses. Without the bound, a huge pipe is read in full before it is refused.
export function readStdin(maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; process.stdin.destroy(); reject(error); } };
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes + 1) {
        fail(new KeystoreError('BAD_VALUE', 'value too long'));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8').replace(/\n$/, ''));
    });
    process.stdin.once('error', fail);
  });
}

// Reads one line (the pasted pairing code). More than maxBytes before a newline is refused.
export function readLine(maxBytes) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const done = (fn, v) => { process.stdin.off('data', onData); process.stdin.off('end', onEnd); process.stdin.pause(); fn(v); };
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) return done(resolve, buf.slice(0, nl).replace(/\r$/, ''));
      if (Buffer.byteLength(buf) > maxBytes) done(reject, new Error('the pasted line is too long'));
    };
    const onEnd = () => done(resolve, buf);
    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
  });
}

/**
 * P7 `scarloop login <provider>` on a terminal: one line typed with nothing shown (no characters, no stars), so a key
 * never reaches the screen or the scrollback. Resolves with the text, or null on Ctrl-C / Esc. At most maxBytes.
 */
export function readSecret(prompt, { input = process.stdin, output = process.stderr, maxBytes = MAX_VALUE_BYTES } = {}) {
  return new Promise((resolve) => {
    let value = '';
    const raw = typeof input.setRawMode === 'function';
    output.write(prompt);
    const done = (v) => {
      input.off('data', onData);
      if (raw) input.setRawMode(false);
      input.pause();
      output.write('\n');
      resolve(v);
    };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003' || ch === '\u001b') return done(null);
        if (ch === '\u007f' || ch === '\b') { value = [...value].slice(0, -1).join(''); continue; }
        if (ch >= ' ' && Buffer.byteLength(value + ch) <= maxBytes) value += ch;
      }
    };
    if (raw) input.setRawMode(true);
    input.on('data', onData);
    input.resume();
  });
}

// Reads the audit file, at most maxBytes + 1 bytes, so an oversized file is refused by verifyAudit, not read whole.
export function readAudit(file, maxBytes) {
  if (!existsSync(file)) return null;
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function realDeps(packageJsonUrl) {
  return {
    scarloopHome: process.env.SCARLOOP_HOME || join(homedir(), '.scarloop'),
    pretty: prettyMode(process.env, Boolean(process.stdout.isTTY)),
    // The folder scarloop was started in: the project the coding tools work in (the harness checks it).
    cwd: process.env.SCARLOOP_PROJECT_DIR || process.cwd(),
    terminal: process.stdin.isTTY && process.stdout.isTTY ? { input: process.stdin, output: process.stdout } : null,
    env: process.env,
    fetch: globalThis.fetch,
    now: () => Date.now(),
    fsp,
    print: (text) => process.stderr.write(text),
    // `scarloop run` draws its live view on the error stream only when that stream is a terminal.
    stderrTTY: process.stderr.isTTY ? { columns: () => process.stderr.columns || 80, rows: () => process.stderr.rows || 24 } : null,
    readLine,
    readAudit,
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (t) => clearInterval(t),
    onStop: (fn) => { for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => { fn(); }); },
    // P1 `scarloop start --background`: `scarloop start` in its own process session (detached: no terminal, so closing the
    // terminal does not stop it), output to a 0600 log. Returns {pid, exited: Promise<exit code>}; the caller waits for the socket to answer.
    spawnHarness: ({ log, cwd }) => {
      const fd = openSync(log, 'w', 0o600);
      try {
        chmodSync(log, 0o600);
        const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url)), 'start'], { detached: true, stdio: ['ignore', fd, fd], cwd, env: process.env });
        const exited = new Promise((r) => { child.once('exit', (code) => r(code ?? 1)); child.once('error', () => r(1)); });
        child.unref();
        return { pid: child.pid, exited };
      } finally {
        closeSync(fd);
      }
    },
    version: readVersion(fileURLToPath(packageJsonUrl)),
    pathEnv: process.env.PATH || '',
    fsOps: { realpath: realpathSync, isExecutable },
    readStdin,
    readSecret: (prompt) => readSecret(prompt),
    // P7 `mcp login`: show the sign-in page in the person's browser (an https URL, or http on this computer, checked by
    // mcp-oauth.mjs before it gets here; passed as one argument, never through a shell). The printed line is the fallback.
    openUrl: async (url) => {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
      if (!opener || !/^https?:\/\//.test(url)) return;
      const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    },
    mcpStreams: () => ({ input: process.stdin, output: process.stdout }),
    platform: process.platform,
    readMachineId: () => readMachineId({
      platform: process.platform,
      readFile: (p) => readFileSync(p, 'utf8'),
      exec: (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }),
    }),
    makeKeystore: ({ allowEphemeral, noKeychain = false }) =>
      createKeystore({ platform: process.platform, env: process.env, exec, which: (n) => (noKeychain ? null : which(n)), allowEphemeral }),
  };
}
