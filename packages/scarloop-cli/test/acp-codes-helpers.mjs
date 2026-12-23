// test helpers (t.harness.error_codes, t.harness.offered_models): a real test harness with the scripted fake ACP agent
// (fixtures/fake-acp-agent.mjs) under several agent names, a movable clock, a switchable audit fault and a raw socket
// POST (for the 413, where the harness ends the request early). No network, no real agent, no model.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import * as nodeFsp from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { harnessStream } from '../src/harness-client.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

export const RUNNER = fileURLToPath(new URL('../../../target/release/scarloop-sandbox', import.meta.url));
export const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const WS = '11111111-1111-4111-8111-111111111111';

/** The person's environment with no FAKE_ACP_* setting, so every fixture is chosen by its own argv flags. */
export function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^FAKE_ACP_/.test(k)));
  return { ...env, ...extra };
}

/** A fake agent entry: the fake agent started with these argv flags. */
export const fakeAgent = (flags = [], more = {}) => ({ command: process.execPath, args: [FAKE, ...flags], label: 'fake agent', ...more });

/**
 * A real harness. agents: extra entries for deps.acpAgents (beside `fake` and `missing`). deps: extra harness deps.
 * Returns {h, proj, userHome, cloud ({beat}: the heartbeat status the cloud answers), tick(ms), breakAudit(), run(body)}.
 */
export async function setupHarness({ agents = {}, deps: extraDeps = {} } = {}) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'README.md'), '# demo\nTeh first line has a typo.\n');
  let clock = 1_000_000;
  // r2: the cloud's heartbeat answer is the test's to set (`cloud.beat`): a route's one on-demand heartbeat must fail
  // (503) where a test means the sign-in to stay stale.
  const cloud = { beat: 204 };
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } }], [/\/heartbeat$/, () => ({ status: cloud.beat })]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => clock, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER, askTimeoutMs: 5_000 };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const base = makeDeps({ ...opts, makeProvider: () => { throw new Error('an ACP run called a Scarloop model'); } });
  // The audit fault: once broken, every fsp call naming the audit file fails as a disk fault would.
  let auditPath = null;
  let broken = false;
  const realFsp = { ...(base.fsp ?? nodeFsp) }; // a plain copy: a Proxy over a module namespace is not needed
  const fsp = new Proxy(realFsp, {
    get(t, k) {
      const v = t[k];
      if (typeof v !== 'function') return v;
      return (...a) => {
        if (broken && auditPath && a.some((x) => typeof x === 'string' && x === auditPath)) return Promise.reject(Object.assign(new Error('EIO: a fake disk fault'), { code: 'EIO' }));
        return v.apply(t, a);
      };
    },
  });
  const deps = { ...base, fsp,
    acpAgents: { fake: fakeAgent(), missing: { command: 'no-such-acp-agent-xyz', args: [], label: 'Missing agent' }, ...agents },
    env: cleanEnv(), ...extraDeps };
  const h = await startHarness(deps);
  auditPath = h.paths.audit;
  const run = async (body) => {
    const events = [];
    const r = await harnessStream(h.socketPath, '/v1/acp-runs', { cwd: proj, ...body }, (o) => events.push(o), 60_000);
    return { ...r, events };
  };
  return { h, proj, userHome, run, cloud, deps, tick: (ms) => { clock += ms; }, breakAudit: () => { broken = true; } };
}

/** One POST written by hand on the socket; the answer is read even when the harness ends the request early. */
export function rawPost(socketPath, path, payload) {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    let data = '';
    let settled = false;
    s.setEncoding('utf8');
    s.on('data', (c) => { data += c; });
    const done = () => {
      if (settled) return;
      settled = true;
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      const at = data.indexOf('\r\n\r\n');
      const rest = at >= 0 ? data.slice(at + 4) : '';
      const a = rest.indexOf('{');
      const b = rest.lastIndexOf('}');
      let body = {};
      try { body = a >= 0 && b > a ? JSON.parse(rest.slice(a, b + 1)) : {}; } catch { body = {}; }
      resolve({ status: m ? Number(m[1]) : 0, body });
    };
    s.on('close', done);
    s.on('error', () => { /* the harness cut the request; what it answered first is in data */ });
    s.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n`);
    s.end(payload);
  });
}

/** The do-nothing gate for direct openAcpSession calls (no fixture here reads, writes or asks). */
export const NO_GATE = Object.freeze({ read: async () => '', write: async () => {}, permission: async () => false });
