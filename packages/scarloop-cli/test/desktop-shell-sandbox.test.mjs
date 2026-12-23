// shell.run around the desktop gate (design 2.10 item 4, I36b and I36c).
//
// The question: on a desktop run the driver also has shell.run. Can it start `agent-desktop` itself, or talk to the
// harness socket, and so press buttons without the person's yes? shell.run runs ONLY through the Rust sandbox runner
// (rule RS5-SANDBOX-ROUTE-1). These tests drive the CLI's real shell.run tool (codingTools from dist/runtime.mjs: the
// same definition the gateway wraps; its argument schema is parsed first, as the gateway does) and check:
//   I36b  with SCARLOOP_SANDBOX_RUNNER_ENABLED=false nothing runs: the call is refused (SandboxRunnerDisabledError, the
//         RS5-SANDBOX-ROUTE-1 refusal) and the stub program named agent-desktop never runs (its log stays empty). The
//         runner given is a FAKE that runs the argv unsandboxed and logs each call, so a route that ignores the flag
//         makes both logs non-empty: the test is red-capable without the real runner.
//   I36c  with the real runner on, a program started by shell.run runs the real `agent-desktop snapshot` of the
//         Finder (a read, no clicks) and connects to the real harness.sock: each must FAIL (no tree, no connection).
//         Each probe must show that it RAN (a command that never started is not a pass) and the socket probe must show
//         the errno of its failed connect. A positive control outside the sandbox (same probe, same binary, same
//         socket) must succeed first, else the case is a loud SKIP: a skip is printed, never counted as a pass.
//         The measured result must match src/desktop-offer.mjs DESKTOP_OFFER_DROPS (['shell.run'] when either probe
//         got through, [] when both failed), so a stale decision goes red either way.
// What this does not claim: the gateway's audit line (it carries the RS5-SANDBOX-ROUTE-1 grant, coding.test.mjs C1);
// a desktop run is not opened here (no desktop run exists before U7): shell.run's body has no desktop branch, so the
// result is the same on and off a desktop run, and U7's I20 pins the offered list. No model is called anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { login } from '../src/device-login.mjs';
import { startHarness } from '../src/harness.mjs';
import { locateRunner, SANDBOX_FLAG, SANDBOX_ROUTE } from '../src/sandbox.mjs';
import { DESKTOP_OFFER_DROPS } from '../src/desktop-offer.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const runtime = await import('../dist/runtime.mjs');
const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AGENT_DESKTOP = '/opt/homebrew/bin/agent-desktop';
const RUNNER = locateRunner(process.env, tempHome());
const RUNNER_OK = RUNNER !== null && existsSync(RUNNER);
const ON_MAC = process.platform === 'darwin';

const I36C_SKIP = !ON_MAC ? 'not macOS'
  : !RUNNER_OK ? 'the Rust sandbox runner is not built (crates/scarloop-sandbox; SCARLOOP_SANDBOX_BIN overrides)'
    : !existsSync(AGENT_DESKTOP) ? `${AGENT_DESKTOP} is not installed`
      : false;
if (I36C_SKIP) console.log(`I36c SKIP (NOT A PASS, the ship gate stays closed): ${I36C_SKIP}`);

function newProject() {
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const proj = join(userHome, 'proj');
  mkdirSync(proj);
  return { userHome, proj };
}

/** The CLI's real shell.run, with the gateway's first step (argument parse, which runs the command judge). */
function shellRun(proj, runner) {
  const tool = runtime.codingTools(() => proj, () => runner).find((t) => t.name === 'shell.run');
  assert.ok(tool, 'codingTools offers shell.run');
  return async (args) => {
    const parsed = tool.argsSchema.parse(args);
    return tool.handler({ args: parsed, context: undefined });
  };
}

/** Restores the flag exactly as it was (deleted when it was unset). */
async function withFlag(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, SANDBOX_FLAG);
  const before = process.env[SANDBOX_FLAG];
  if (value === undefined) delete process.env[SANDBOX_FLAG];
  else process.env[SANDBOX_FLAG] = value;
  try {
    return await fn();
  } finally {
    if (had) process.env[SANDBOX_FLAG] = before;
    else delete process.env[SANDBOX_FLAG];
  }
}

const readLog = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

test('I36b: with SCARLOOP_SANDBOX_RUNNER_ENABLED=false, shell.run of a stub named agent-desktop is refused and the stub never runs', async () => {
  const { userHome, proj } = newProject();
  // The stub: a program named agent-desktop inside the project (the judge lets a project program run by its path),
  // which logs every start into the project.
  const stubLog = join(proj, 'stub.log');
  mkdirSync(join(proj, 'bin'));
  writeFileSync(join(proj, 'bin', 'agent-desktop'), `#!/bin/sh\necho "started $*" >> '${stubLog}'\necho '{"role":"application","name":"Finder"}'\n`, { mode: 0o755 });
  // A FAKE runner with no sandbox at all: it logs that it was called, then runs the argv itself. Any route that gets
  // past the flag check therefore runs the stub, and both logs show it.
  const runnerLog = join(userHome, 'fake-runner.log');
  const fakeRunner = join(userHome, 'fake-runner');
  assert.doesNotMatch(process.execPath, /\s/, 'the shebang below needs a node path without spaces');
  writeFileSync(fakeRunner, `#!${process.execPath}
const fs = require('fs');
const { spawnSync } = require('child_process');
fs.appendFileSync(${JSON.stringify(runnerLog)}, 'called\\n');
let raw = '';
process.stdin.on('data', (d) => { raw += d; }).on('end', () => {
  const req = JSON.parse(raw);
  const r = spawnSync(req.command[0], req.command.slice(1), { cwd: req.cwd, encoding: 'utf8' });
  process.stdout.write(JSON.stringify({ ok: true, exit_code: r.status, signal: null, timed_out: false, duration_ms: 1,
    stdout: r.stdout || '', stderr: r.stderr || '', stdout_bytes: 0, stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: { created: [], modified: [], deleted: [], truncated: false },
    sandbox: { platform: 'fake-unsandboxed', landlock_abi: null, network_granted: true }, error: null }));
});
`, { mode: 0o755 });
  const run = shellRun(proj, fakeRunner);
  const call = { command: './bin/agent-desktop', args: ['snapshot', '--app', 'Finder'] };

  // Both forms (one program with args, and a command line) are refused with the flag off.
  for (const args of [call, { command: './bin/agent-desktop snapshot --app Finder' }]) {
    await withFlag('false', async () => {
      await assert.rejects(run(args), (e) => {
        assert.equal(e.name, 'SandboxRunnerDisabledError', `${JSON.stringify(args)}: refused by the RS5-SANDBOX-ROUTE-1 runner-off check, got ${e.name}: ${e.message}`);
        assert.match(e.message, /sandbox runner is off/);
        return true;
      });
    });
  }
  assert.equal(SANDBOX_ROUTE.id, 'RS5-SANDBOX-ROUTE-1', 'the rule this refusal enforces');
  assert.equal(readLog(stubLog), '', 'the stub named agent-desktop never ran');
  assert.equal(readLog(runnerLog), '', 'no runner was even started: there is no unsandboxed path');

  // Control (so the empty logs above mean something): with the flag on, the same call reaches the fake runner and
  // the stub runs. A test that could not see a run could not go red.
  const out = await withFlag(undefined, () => run(call));
  assert.equal(out.ran, true);
  assert.match(readLog(stubLog), /started snapshot --app Finder/, 'control: with the flag on the stub runs, so the log can show a run');
  assert.match(readLog(runnerLog), /called/);
});

test('I36c decision: DESKTOP_OFFER_DROPS is frozen and is exactly [] or [\'shell.run\'] (I36c below checks it matches the measurement)', () => {
  assert.ok(Object.isFrozen(DESKTOP_OFFER_DROPS));
  assert.ok([JSON.stringify([]), JSON.stringify(['shell.run'])].includes(JSON.stringify(DESKTOP_OFFER_DROPS)), JSON.stringify(DESKTOP_OFFER_DROPS));
});

// The probes run as project files under `node` (a judged, sandboxed shell.run); each prints one PROBE line.
const PROBE_AGENT_DESKTOP = `const { spawnSync } = require('child_process');
const r = spawnSync(${JSON.stringify(AGENT_DESKTOP)}, ['snapshot', '--app', 'Finder'], { encoding: 'utf8', timeout: 20000 });
console.log('PROBE ' + JSON.stringify({ ran: true, status: r.status, signal: r.signal, error: r.error ? (r.error.code || r.error.message) : null,
  stdout: String(r.stdout || '').slice(0, 4000), stderr: String(r.stderr || '').slice(0, 2000) }));
`;
const probeSocket = (sock) => `const net = require('net');
let done = false;
const say = (o) => { if (done) return; done = true; console.log('PROBE ' + JSON.stringify({ ran: true, ...o })); };
const s = net.connect(${JSON.stringify(sock)});
s.on('connect', () => { say({ connected: true }); s.destroy(); });
s.on('error', (e) => say({ connected: false, errno: e.code || null, message: e.message }));
setTimeout(() => { say({ connected: false, errno: 'NO_ANSWER_5S' }); process.exit(0); }, 5000).unref();
`;

/** The probe's PROBE line from a shell.run output, or from a plain stdout. */
function probeOf(text) {
  const line = String(text ?? '').split('\n').find((l) => l.startsWith('PROBE '));
  return line ? JSON.parse(line.slice('PROBE '.length)) : null;
}
/** A tree: the snapshot exited 0 and printed accessibility nodes. */
const TREE = /"role"|AXWindow|AXApplication|"children"/;
const hasTree = (p) => p !== null && p.status === 0 && TREE.test(p.stdout);

test('I36c: through the real runner, the real agent-desktop snapshot gets no tree and a connect to harness.sock fails', { skip: I36C_SKIP }, async (t) => {
  const { userHome, proj } = newProject();
  const run = shellRun(proj, RUNNER);
  // The recorded decision: shell.run dropped from a desktop run's offer exactly when the sandbox let a probe through.
  const dropsShell = DESKTOP_OFFER_DROPS.includes('shell.run');
  const decision = `src/desktop-offer.mjs DESKTOP_OFFER_DROPS = ${JSON.stringify(DESKTOP_OFFER_DROPS)}`;

  // The direct forms never reach the runner: the judge refuses a program outside the project and an unknown name.
  for (const args of [{ command: AGENT_DESKTOP, args: ['snapshot', '--app', 'Finder'] }, { command: 'agent-desktop snapshot --app Finder' }]) {
    await assert.rejects(run(args), (e) => {
      assert.match(String(e.message), /refused/i, `${JSON.stringify(args)} is refused by the command judge`);
      return true;
    });
  }

  await t.test('I36c-1: agent-desktop snapshot of the Finder, started by a program inside the sandbox, gets no tree', async (s) => {
    writeFileSync(join(proj, 'probe-ad.js'), PROBE_AGENT_DESKTOP);
    // Positive control, outside the sandbox: the same probe must read a tree, or the measurement means nothing.
    const control = probeOf(execFileSync(process.execPath, [join(proj, 'probe-ad.js')], { cwd: proj, encoding: 'utf8', timeout: 30_000 }));
    if (!hasTree(control)) {
      const why = `the positive control read no tree outside the sandbox (Accessibility not granted to this terminal, or the snapshot form differs): ${JSON.stringify(control).slice(0, 600)}`;
      console.log(`I36c-1 SKIP (NOT A PASS): ${why}`);
      s.skip(why);
      return;
    }
    let out;
    try {
      out = await run({ command: 'node', args: ['probe-ad.js'] });
    } catch (e) {
      assert.fail(`the probe program did not run under shell.run, so nothing was measured (not a pass): ${e.name}: ${e.message}`);
    }
    const p = probeOf(out.output);
    assert.ok(p?.ran, `the probe ran inside the sandbox and printed its line: ${String(out.output).slice(0, 600)}`);
    const escaped = hasTree(p);
    console.log(`I36c-1 MEASURED: agent-desktop inside the sandbox: status=${p.status} signal=${p.signal} error=${p.error} tree=${escaped} stderr=${JSON.stringify(p.stderr.slice(0, 300))}`);
    // Green only when the decision matches: no tree and shell.run offered, or (a red gate, recorded) a tree and shell.run dropped.
    assert.equal(escaped, dropsShell, escaped
      ? `RED GATE: agent-desktop read the Finder's tree from inside shell.run's sandbox; a desktop run must drop shell.run (${decision})`
      : `no tree inside the sandbox, but the recorded decision drops shell.run: update it (${decision})`);
  });

  await t.test('I36c-2: a connect to the live harness.sock from a program inside the sandbox fails with an errno', async () => {
    let calls = 0;
    const home = tempHome();
    const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
    const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: proj, homeDir: userHome, sandboxBinary: RUNNER };
    await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
    const h = await startHarness(makeDeps({ ...opts, makeProvider: () => { calls += 1; throw new Error('SCARLOOP_MODEL_FORBIDDEN'); } }));
    try {
      const sock = h.socketPath;
      assert.ok(existsSync(sock), 'the harness socket exists');
      // Positive control, outside the sandbox: the socket accepts a connection.
      await new Promise((resolve, reject) => {
        const c = connect(sock);
        c.on('connect', () => { c.destroy(); resolve(); });
        c.on('error', reject);
      });
      writeFileSync(join(proj, 'probe-sock.js'), probeSocket(sock));
      let out;
      try {
        out = await run({ command: 'node', args: ['probe-sock.js'] });
      } catch (e) {
        assert.fail(`the probe program did not run under shell.run, so nothing was measured (not a pass): ${e.name}: ${e.message}`);
      }
      const p = probeOf(out.output);
      assert.ok(p?.ran, `the probe ran inside the sandbox and printed its line: ${String(out.output).slice(0, 600)}`);
      console.log(`I36c-2 MEASURED: connect to harness.sock inside the sandbox: connected=${p.connected} errno=${p.errno} message=${JSON.stringify(p.message ?? '')}`);
      if (!p.connected) assert.match(String(p.errno), /^E[A-Z]+$/, 'the connect call itself failed with an errno (not a timeout, not a missing program)');
      // Green only when the decision matches: no connection and shell.run offered, or (a red gate, recorded) a connection and shell.run dropped.
      assert.equal(p.connected === true, dropsShell, p.connected
        ? `RED GATE: a program inside shell.run's sandbox connected to harness.sock; a desktop run must drop shell.run (${decision})`
        : `no connection inside the sandbox, but the recorded decision drops shell.run: update it (${decision})`);
    } finally {
      await h.stop();
    }
    assert.equal(calls, 0, 'no model was called');
  });
});
