// Shared test helpers for SDK-1c: a fake keychain (the secret-tool protocol, in memory) and deps.
import './temp-root.mjs';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeystore } from '../src/keystore.mjs';
import { readAudit } from '../src/deps.mjs';

export function fakeKeychain() {
  const items = new Map();
  const exec = async (_file, args, { input }) => {
    const get = (flag) => args[args.indexOf(flag) + 1];
    if (args[0] === 'store') { items.set(get('account'), input); return { code: 0, stdout: '' }; }
    if (args[0] === 'lookup') {
      const v = items.get(get('account'));
      return v === undefined ? { code: 1, stdout: '' } : { code: 0, stdout: v + '\n' };
    }
    if (args[0] === 'clear') { items.delete(get('account')); return { code: 0, stdout: '' }; }
    return { code: 9, stdout: '' };
  };
  return { exec, items };
}

export const tempHome = () => mkdtempSync(join(tmpdir(), 'scarloop-1c-'));

// opts: {home, keychain (fakeKeychain() or null for none), fetch, lines: [..], now, env}
export function makeDeps(opts) {
  const lines = [...(opts.lines ?? [])];
  const printed = [];
  const timers = [];
  return {
    scarloopHome: opts.home,
    // The existing suite never runs with the front door; the door's own tests set 'on' (front-helpers.mjs).
    frontDoor: 'off',
    // Likewise memory-pick; the memory tests set 'on' themselves (memory-wiring.test.mjs).
    memoryPick: 'off',
    cwd: opts.cwd,
    ...(opts.runDeadlineMs ? { runDeadlineMs: opts.runDeadlineMs } : {}),
    // A test never keeps the real computer awake unless it passes its own keepAwake.
    keepAwake: opts.keepAwake ?? { supported: false, hold: () => () => {} },
    ...(opts.sleepClock ? { sleepClock: opts.sleepClock } : {}),
    ...(opts.driveDeadlineMs ? { driveDeadlineMs: opts.driveDeadlineMs } : {}),
    ...(opts.completionFetch ? { completionFetch: opts.completionFetch } : {}),
    ...(opts.completionUrl ? { completionUrl: opts.completionUrl } : {}),
    ...(opts.askTimeoutMs ? { askTimeoutMs: opts.askTimeoutMs } : {}),
    ...(opts.web ? { web: opts.web } : {}),
    ...(opts.sandboxBinary !== undefined ? { sandboxBinary: opts.sandboxBinary } : {}),
    ...(opts.codeEditors ? { codeEditors: opts.codeEditors } : {}),
    homeDir: opts.homeDir,
    policyTables: opts.policyTables,
    makeProvider: opts.makeProvider,
    fetch: opts.fetch ?? globalThis.fetch,
    now: opts.now ?? (() => Date.now()),
    fsp: opts.fsp ?? fsp,
    print: (t) => printed.push(t),
    printed,
    readLine: async () => lines.shift() ?? '',
    readStdin: async () => opts.stdin ?? '',
    readAudit,
    setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearInterval: (t) => { t.cleared = true; },
    timers,
    makeKeystore: ({ allowEphemeral, noKeychain = false }) => opts.keychain && !noKeychain
      ? createKeystore({ platform: 'linux', which: () => true, exec: opts.keychain.exec, allowEphemeral })
      : createKeystore({ platform: 'linux', which: () => false, env: opts.env ?? {}, allowEphemeral }),
  };
}

export function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(p));
    else if (statSync(p).isFile()) out.push(p);
  }
  return out;
}
export const anyFileContains = (dir, needle) => filesUnder(dir).some((f) => readFileSync(f).includes(needle));

// A fetch that records calls and answers from a table {path-regex: status}.
export function scriptedFetch(table) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    for (const [re, answer] of table) {
      if (re.test(url)) {
        const a = typeof answer === 'function' ? answer(url, JSON.parse(init.body)) : answer;
        return new Response(a.status === 204 ? null : JSON.stringify(a.body ?? {}), { status: a.status });
      }
    }
    return new Response('{}', { status: 404 });
  };
  return { fetch, calls };
}
