// rows S6, S6b, S6c, S6d, S6e, S6f, S7, S8, S9, S9a, S9b, S11: the local mini screen's runner and its host side, on a
// real headless Chromium, fixture pages only (https://fixture.scarloop.test, served by the runner itself). No model, no
// network: every off-list host below exists nowhere, and each test shows it is refused before any connection. S13 is
// the existing container specs.
import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FIXTURE_PASSWORD, LOCAL_FIXTURE_PAGES, OFF_NAV_HOST, OFF_REDIRECT_HOST, OFF_SCRIPT_HOST, OFF_WS_HOST, REBIND_HOST,
} from '../../../infrastructure/browser-runner/fixtures/local-pages.mjs';
import { withRawRunner } from './raw-runner.mjs';

process.env.NODE_ENV = 'test';
// §11.1: the local runner is always headless (no window on the person's screen); there is no switch.
const root = new URL('..', import.meta.url).pathname;
const CHROMIUM = '/opt/homebrew/bin/chromium';
// r3: without it a screen would pick Google Chrome when installed; the tests pin Chromium.
process.env.SCARLOOP_CHROMIUM = CHROMIUM;
const FIXTURE = 'https://fixture.scarloop.test';
const ALLOWED = 'allowed.example';

const SKIP = !existsSync(CHROMIUM)
  ? `A29 local browser tests skipped: no Chromium at ${CHROMIUM}`
  : !existsSync(join(root, 'node_modules/playwright-core/package.json'))
    ? 'A29 local browser tests skipped: playwright-core is not installed (packages/scarloop-cli/node_modules/playwright-core; `npm run build` links it in a repo checkout)'
    : false;
if (SKIP) process.stdout.write(`# ${SKIP}\n`);

const local = () => import('../src/browser-local.mjs');
const hostBundle = () => import(join(root, 'dist/browser-host.mjs'));

async function waitFor(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Every process (not this one) whose command line names `dir`. */
function processesNaming(dir) {
  const dirs = [dir];
  try { dirs.push(realpathSync(dir)); } catch { /* gone */ }
  const out = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return out.split('\n').map((r) => /^\s*(\d+)\s+(.*)$/.exec(r)).filter(Boolean)
    .filter((m) => Number(m[1]) !== process.pid && dirs.some((d) => m[2].includes(d))).map((m) => Number(m[1]));
}

function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p)); else out.push(p);
  }
  return out;
}

/** One screen for one test; closed and its parent removed in `finally`. */
async function withScreen(options, body) {
  const { launchLocalBrowser } = await local();
  const parent = mkdtempSync(join(tmpdir(), 'qv-screens-'));
  const logs = [];
  let screen = null;
  try {
    screen = await launchLocalBrowser({
      slug: 'fixture', hosts: [ALLOWED], slot: 0, fixtures: LOCAL_FIXTURE_PAGES, parentDir: parent,
      onLog: (line) => logs.push(line), ...options,
    });
    await body({ screen, logs, parent, host: await hostBundle() });
  } finally {
    await screen?.close().catch(() => undefined);
    rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * One action through the gate, as the agent's loop will do it: read the page, build the gate's snapshot, get an
 * allow verdict (its receipt), and call the adapter's guarded perform. Returns the committed action.
 */
async function gated(host, screen, verb, pick, value) {
  const cap = await screen.adapter.capture('browser');
  const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root, windowRedacted: cap.windowRedacted });
  const el = snapshot.elements.find(pick);
  assert.ok(el, `no element for ${verb} on ${screen.adapter.page.url}`);
  const verdict = host.evaluateGate({
    snapshot,
    action: { verb, ref: el.ref, perceivedRole: el.role, perceivedName: el.name, ...(value !== undefined ? { payload: { value } } : {}), reversibility: 'reversible' },
    policy: undefined,
    autonomy: { level: 3, caps: { maxActionsPerHour: 1_000 } },
  });
  assert.equal(verdict.allowed, true, verdict.reason);
  const committed = { verb, target: { role: el.role, name: el.name, path: el.path }, ...(value !== undefined ? { payload: value } : {}), receipt: verdict.receipt };
  await screen.adapter.perform(committed);
  return committed;
}
const goto = (host, screen, path) => gated(host, screen, 'navigate', (e) => e.role === 'addressbar', FIXTURE + path);

const proxyLines = (logs, h) => logs.filter((l) => l.includes(' proxy ') && l.includes(`host=${h} `));
// r2d: the route writes `route abort host=<h>` only after Chromium failed that request with ERR_BLOCKED_BY_CLIENT, so
// this exact line proves the route's abort itself, not a proxy refusal or another path.
const routeAborted = (logs, h) => logs.some((l) => l === `scarloop-runner route abort host=${h}`);
// Any route decision line naming the host (S6e: with the route layer off there must be none).
const routeDenied = (logs, h) => logs.some((l) => l.startsWith('scarloop-runner route ') && l.includes(` host=${h}`));
const proxyDenied = (logs, h, reason) => logs.some((l) => l.includes(`proxy deny host=${h} port=443 reason=${reason}`));
const proxyAllowed = (logs, h) => logs.some((l) => l.includes(`proxy allow host=${h} `));

test('S6 egress (route layer): an off-list script is aborted by the route, a page that leaves the list ends OFF_ALLOWLIST, and no off-list host is ever let through', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, logs, host }) => {
    await goto(host, screen, '/off-script');
    await waitFor(() => routeAborted(logs, OFF_SCRIPT_HOST), `the route itself to abort ${OFF_SCRIPT_HOST} (line "scarloop-runner route abort host=${OFF_SCRIPT_HOST}")`);
    assert.equal(logs.some((l) => l.startsWith('scarloop-runner route unconfirmed ') && l.includes(` host=${OFF_SCRIPT_HOST} `)), false,
      `a request to ${OFF_SCRIPT_HOST} reached the route but was not blocked by it`);

    await goto(host, screen, '/off-nav');
    // The page is no longer on the list: the next tree read is refused, so nothing of it reaches the agent.
    const code = await waitFor(async () => {
      try { await screen.adapter.capture('browser'); return null; } catch (e) { return e.code; }
    }, 'the tree read to be refused');
    assert.equal(code, 'OFF_ALLOWLIST');

    // Chromium pre-connects to an off-list link (the proxy logs `deny … reason=off_list`): that is the floor
    // working, so deny lines are fine. What must never appear is a proxy `allow` for an off-list host.
    for (const h of [OFF_SCRIPT_HOST, OFF_NAV_HOST, OFF_REDIRECT_HOST, OFF_WS_HOST]) {
      assert.equal(proxyAllowed(logs, h), false, `the proxy opened a tunnel to ${h}`);
      assert.ok(proxyLines(logs, h).every((l) => l.includes(' proxy deny ')), `a non-deny proxy line for ${h}`);
    }
  });
});

test('S6b redirect: an allowed fixture URL that 302s off the list reaches the proxy and is refused there, never relayed', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, logs, host }) => {
    await assert.rejects(goto(host, screen, '/redirect-off'), (e) => e.code === 'NAVIGATION_FAILED');
    await waitFor(() => proxyDenied(logs, OFF_REDIRECT_HOST, 'off_list'), `the proxy to refuse ${OFF_REDIRECT_HOST}`);
    assert.equal(proxyAllowed(logs, OFF_REDIRECT_HOST), false, 'the proxy opened a tunnel to the off-list host');
  });
});

test('S6c WebSocket: wss:// to an off-list host is refused at the proxy', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, logs, host }) => {
    await goto(host, screen, '/ws-off');
    await waitFor(() => proxyDenied(logs, OFF_WS_HOST, 'off_list'), `the proxy to refuse ${OFF_WS_HOST}`);
    assert.equal(proxyAllowed(logs, OFF_WS_HOST), false);
  });
});

test('S6d rebinding: an allowed name that resolves to 127.0.0.1 is refused as non-public, no tunnel opened', { skip: SKIP }, async () => {
  await withScreen({ hosts: [REBIND_HOST], test: { resolve: { [REBIND_HOST]: '127.0.0.1' } } }, async ({ screen, logs, host }) => {
    await goto(host, screen, '/rebind');
    await waitFor(() => proxyDenied(logs, REBIND_HOST, 'non_public'), `the proxy to refuse ${REBIND_HOST} as non-public`);
    assert.equal(proxyAllowed(logs, REBIND_HOST), false);
  });
});

test('S6e proxy alone: with the route layer off, the off-list script is still refused at the proxy', { skip: SKIP }, async () => {
  await withScreen({ test: { routeLayer: false } }, async ({ screen, logs, host }) => {
    assert.ok(logs.some((l) => l.includes('route layer off')), 'the route layer was not switched off');
    await goto(host, screen, '/off-script');
    await waitFor(() => proxyDenied(logs, OFF_SCRIPT_HOST, 'off_list'), `the proxy to refuse ${OFF_SCRIPT_HOST}`);
    assert.equal(proxyAllowed(logs, OFF_SCRIPT_HOST), false);
    assert.equal(routeDenied(logs, OFF_SCRIPT_HOST), false);
  });
});

test('S6f loopback: fetches to a 127.0.0.1 listener and to the proxy port go through the proxy and are refused; zero accepts; the bypass flag is on the command line', { skip: SKIP }, async () => {
  let accepts = 0;
  const listener = createServer((s) => { accepts += 1; s.destroy(); });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const listenerPort = listener.address().port;
  try {
    await withScreen({ test: { routeLayer: false } }, async ({ screen, logs, host }) => {
      const { commandLine } = await screen.info();
      // Playwright's own default is switched off by the CLI, so this flag is there only because the runner asks.
      assert.ok(commandLine.some((a) => a.startsWith('--proxy-bypass-list=') && a.includes('<-loopback>')), 'no <-loopback> in --proxy-bypass-list');
      const proxyPort = Number(/^--proxy-server=http:\/\/127\.0\.0\.1:(\d+)$/.exec(commandLine.find((a) => a.startsWith('--proxy-server=')) ?? '')?.[1]);
      assert.ok(Number.isInteger(proxyPort) && proxyPort > 0, 'no loopback --proxy-server');
      await goto(host, screen, `/loopback?ports=${listenerPort},${proxyPort}`);
      for (const port of [listenerPort, proxyPort]) {
        await waitFor(() => logs.some((l) => l.includes(`proxy deny host=127.0.0.1 port=${port} reason=plain_http`)), `the proxy to refuse 127.0.0.1:${port}`);
      }
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(accepts, 0, 'a loopback connection bypassed the proxy');
    });
  } finally {
    listener.close();
  }
});

test('S7 sandbox: the real Chromium command line has no --no-sandbox, and has the proxy, a user-data-dir and --disable-quic', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen }) => {
    const info = await screen.info();
    // §11.1: every local screen is headless (no window on the person's screen) and keeps its sandbox.
    assert.ok(info.commandLine.some((a) => a.startsWith('--headless')), 'Chromium is not headless');
    assert.ok(info.commandLine.length > 5, 'the command line was not read');
    assert.equal(info.commandLine.includes('--no-sandbox'), false, 'Chromium runs without its sandbox');
    assert.ok(info.commandLine.some((a) => a.startsWith('--proxy-server=http://127.0.0.1:')));
    assert.ok(info.commandLine.some((a) => a.startsWith('--user-data-dir=')));
    assert.ok(info.commandLine.includes('--disable-quic'));
    assert.ok(info.commandLine.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
    assert.match(info.chromiumVersion ?? '', /^\d+\.\d+/);
  });
});

test('S8 op allow-list: the agent\'s adapter gets BAD_REQUEST for snapshot, frame, person, reveal, state_export and state_import; the runner itself refuses snapshot, reveal and the state ops; frame and person reach only the viewer', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, host }) => {
    await goto(host, screen, '/form');
    const a = screen.adapter;
    const calls = {
      snapshot: () => a.snapshot(),
      // §11.2: the runner serves frame and person (for the viewer), so these two are refused by the host-side agent
      // channel. Sabotage (drop that filter): the adapter gets a frame and this fails.
      frame: () => a.frame(),
      person: () => a.personInput({ kind: 'key', key: 'Tab' }),
      reveal: () => a.reveal(),
      state_export: () => a.exportState(),
      state_import: () => a.importState({ cookies: [], origins: [] }),
    };
    for (const [op, call] of Object.entries(calls)) {
      await assert.rejects(call(), (e) => e.code === 'BAD_REQUEST', `${op} reached the runner through the agent's adapter`);
    }
    // The person's path is the viewer: it gets a JPEG.
    const jpeg = await screen.viewer.frame();
    assert.ok(Buffer.isBuffer(jpeg) && jpeg[0] === 0xff && jpeg[1] === 0xd8, 'the viewer got no JPEG');
    // The screen still works after the refusals.
    const cap = await a.capture('browser');
    assert.ok(cap.root);
  });
  await withRawRunner(async ({ req }) => {
    for (const op of ['snapshot', 'reveal', 'state_export', 'state_import']) {
      const r = await req({ op, ...(op === 'state_import' ? { state: { cookies: [], origins: [] } } : {}) });
      assert.equal(r.ok, false, `the runner served ${op} in local mode`);
      assert.equal(r.code, 'BAD_REQUEST', `${op}: ${r.code}`);
    }
    const f = await req({ op: 'frame' });
    assert.equal(f.ok, true, f.message);
  });
});

test('S9 no residue: after close the user-data-dir and the screen directory are gone, nothing is in the scarloop home, no process is left', { skip: SKIP }, async () => {
  const scarloopHome = mkdtempSync(join(tmpdir(), 'qv-home-'));
  const before = process.env.SCARLOOP_HOME;
  process.env.SCARLOOP_HOME = scarloopHome;
  try {
    await withScreen({}, async ({ screen, parent, host }) => {
      await goto(host, screen, '/form');
      const { userDataDir } = await screen.info();
      assert.ok(userDataDir, 'no user-data-dir');
      assert.ok(userDataDir.startsWith(parent) || userDataDir.startsWith(realpathSync(parent)), `the profile is outside the screen directory: ${userDataDir}`);
      assert.ok(existsSync(userDataDir));
      await screen.close();
      assert.equal(existsSync(userDataDir), false, 'the profile directory is still there');
      assert.deepEqual(readdirSync(parent), [], 'the screen directory is still there');
      assert.deepEqual(processesNaming(parent), [], 'a browser process is still running');
    });
    assert.deepEqual(filesUnder(scarloopHome), [], 'the browser wrote into the scarloop home');
  } finally {
    if (before === undefined) delete process.env.SCARLOOP_HOME; else process.env.SCARLOOP_HOME = before;
    rmSync(scarloopHome, { recursive: true, force: true });
  }
});

test('S9a SIGKILL: the runner killed before any info call still leaves no directory and no browser process', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, parent }) => {
    assert.equal(readdirSync(parent).length, 1, 'the screen directory was not made under parentDir');
    process.kill(screen.pid, 'SIGKILL');
    await screen.exited;
    // Not close(): the CLI removes the directory because the runner ended.
    await waitFor(() => readdirSync(parent).length === 0, 'the screen directory to be removed', 10_000);
    await waitFor(() => processesNaming(parent).length === 0, 'the browser processes to be gone', 10_000);
  });
});

async function sqliteRows(file, sql) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { assert.fail(`cannot read ${file}: node:sqlite is not available in this Node`); }
  // Chromium holds the database open (and may lock it): read a copy.
  const dir = mkdtempSync(join(tmpdir(), 'qv-sqlite-'));
  try {
    const copy = join(dir, 'db');
    copyFileSync(file, copy);
    for (const ext of ['-journal', '-wal']) if (existsSync(file + ext)) copyFileSync(file + ext, copy + ext);
    const db = new DatabaseSync(copy, { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('S9b off the record: after a typed-and-submitted fixture password, the profile holds no Login Data rows and no fixture cookie', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, host }) => {
    await goto(host, screen, '/password-login');
    await waitFor(async () => {
      try { return (await screen.adapter.capture('browser')) && screen.adapter.page.url === `${FIXTURE}/password-done`; } catch { return false; }
    }, 'the form to be submitted');
    // Give Chromium time to commit anything it would write.
    await new Promise((r) => setTimeout(r, 1_500));
    const { userDataDir } = await screen.info();
    assert.ok(userDataDir && existsSync(userDataDir));
    const loginData = join(userDataDir, 'Default', 'Login Data');
    if (existsSync(loginData)) assert.deepEqual(await sqliteRows(loginData, 'SELECT origin_url FROM logins'), [], 'a password was saved');
    for (const cookies of [join(userDataDir, 'Default', 'Cookies'), join(userDataDir, 'Default', 'Network', 'Cookies')]) {
      if (existsSync(cookies)) {
        assert.deepEqual(await sqliteRows(cookies, "SELECT name FROM cookies WHERE host_key LIKE '%fixture.scarloop.test'"), [], 'a cookie was written to disk');
      }
    }
    // And the password is nowhere in the profile's files.
    const needle = Buffer.from(FIXTURE_PASSWORD);
    for (const f of filesUnder(userDataDir)) {
      let st;
      try { st = statSync(f); } catch { continue; }
      if (!st.isFile() || st.size > 64 * 1024 * 1024) continue;
      let bytes;
      try { bytes = readFileSync(f); } catch { continue; }
      assert.equal(bytes.includes(needle), false, `the password is in ${f}`);
    }
  });
});

test('S11 receipt: an act with a spent receipt throws, the first one acted once', { skip: SKIP }, async () => {
  await withScreen({}, async ({ screen, host }) => {
    await goto(host, screen, '/form');
    const committed = await gated(host, screen, 'type', (e) => e.role === 'textfield' && e.name === 'Email', 'scarloop-s11');
    await assert.rejects(screen.adapter.perform(committed), host.GateReceiptError);
    const cap = await screen.adapter.capture('browser');
    const snapshot = host.buildSnapshot({ app: 'browser', window: cap.window, root: cap.root });
    assert.equal(snapshot.elements.find((e) => e.role === 'textfield' && e.name === 'Email')?.value, 'scarloop-s11');
  });
});

test('S11 source scan: no act/navigate literal in cli/src, info only in browser-local.mjs, and the screen exposes no channel', { skip: SKIP }, async () => {
  const src = join(root, 'src');
  const files = filesUnder(src).filter((f) => /\.(mjs|js|cjs|json)$/.test(f));
  assert.ok(files.length > 10);
  const opLiteral = (op) => new RegExp(`\\bop\\s*:\\s*['"\`]${op}['"\`]`);
  // Other CLI parts speak their own protocols (the desktop helper has its own `act`); the ban covers every file that
  // touches the browser runner, and only browser-local.mjs may name the runner or the host bundle, so no other file
  // can start a runner or build its own channel or adapter.
  const touchesBrowser = (text) => /browser-local|browser-runner|browser-host|BrowserDomAdapter|fixture\.scarloop\.test/.test(text);
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const own = f.endsWith('/browser-local.mjs');
    if (!own) {
      assert.equal(/browser-runner\.mjs|browser-host\.mjs|BrowserDomAdapter/.test(text), false, `${f} reaches the browser runner or adapter itself`);
      // Only the adapter's own code (browser-local.mjs) sends the runner `observe` op (its declare).
      assert.equal(opLiteral('observe').test(text), false, `${f} sends the runner observe op`);
    }
    if (!own && !touchesBrowser(text)) continue;
    assert.equal(opLiteral('act').test(text), false, `${f} writes an act request`);
    assert.equal(opLiteral('navigate').test(text), false, `${f} writes a navigate request`);
    if (!own) {
      assert.equal(opLiteral('info').test(text), false, `${f} asks the runner for info`);
      // A file that uses the screens never reads info (it never goes to chat or a model).
      assert.equal(/\.info\s*\(/.test(text), false, `${f} reads a screen's info`);
    }
  }
  // §11.1 (m8): there is no window. The runner never raises or focuses anything (no bringToFront at all, the `front`
  // op is a no-op), and local mode is headless with no switch to turn it off.
  const runnerSource = join(root, '../../infrastructure/browser-runner/runner.ts');
  if (existsSync(runnerSource)) {
    const runner = readFileSync(runnerSource, 'utf8');
    assert.equal(/activateIgnoringOtherApps|Page\.bringToFront|Target\.activateTarget/.test(runner), false, 'the runner focuses its window');
    assert.equal((runner.match(/bringToFront/g) ?? []).length, 0, 'the runner raises a window');
    assert.match(runner, /case 'front': reply = \{\}; break;/, 'the front op is not a no-op');
    assert.match(runner, /chromium\.launch\(\{\s*chromiumSandbox: true,\s*headless: true,/, 'the local browser is not always headless');
    assert.equal((runner.match(/SCARLOOP_RUNNER_HEADLESS/g) ?? []).length, 0, 'the runner still reads a headless switch');
  }

  const own = readFileSync(join(src, 'browser-local.mjs'), 'utf8');
  const sent = [...own.matchAll(/\bop\s*:\s*['"`](\w+)['"`]/g)].map((m) => m[1]);
  // frame and person are the viewer's; `front` is no longer sent; `observe` is the adapter's own declare.
  assert.deepEqual([...new Set(sent)].sort(), ['fixture', 'frame', 'info', 'observe', 'person']);

  await withScreen({}, async ({ screen }) => {
    // `observe` is the site-memory host's path to the runner; the agent adapter does not carry it.
    assert.deepEqual(Object.keys(screen).sort(), ['adapter', 'close', 'exited', 'fixture', 'frames', 'info', 'observe', 'pid', 'viewer']);
  });
});
