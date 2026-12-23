// daemon-backed sessions. Through the real harness, gateway, ZEN tables and signed audit (scripted model): a session's
// task keeps running when its terminal closes (every step still gated, read back and audited, and the turn saved by
// the harness itself); `scarloop attach` replays the steps so far and then streams the live ones; `scarloop agents` lists
// running, idle and saved sessions; `scarloop status`; `scarloop shutdown [--force]` refuses while work runs and a forced
// stop cancels it without leaving an intent unrecorded; `scarloop doctor --fix` removes a stale socket and pid file and
// makes the private folders private again; `scarloop start --background` (real binary) outlives the command that started
// it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHarness } from '../src/harness.mjs';
import { harnessAttach, harnessRequest, harnessStream } from '../src/harness-client.mjs';
import { verifyAudit } from '../src/audit.mjs';
import { login, publicKeyOf, loadSignIn } from '../src/device-login.mjs';
import { main } from '../src/cli.mjs';
import { sessionStore } from '../src/sessions.mjs';
import { startRepl } from '../src/repl.mjs';
import { PassThrough } from 'node:stream';
import { startCloudFixture } from './contract/start-fixture.mjs';
import { fakeKeychain, makeDeps, tempHome, scriptedFetch } from './helpers.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function model(script) {
  let i = 0;
  const provider = {
    name: 'scripted',
    async chat() {
      const step = script[Math.min(i++, script.length - 1)];
      if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
      const toolCalls = (step.calls ?? []).map(([name, args], n) => ({ id: `c${i}-${n}`, name, args }));
      return { content: step.text ?? null, toolCalls, wantsTools: toolCalls.length > 0, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'scripted' };
    },
  };
  return { provider, calls: () => i, make: () => provider };
}

async function harness(script) {
  const home = tempHome();
  const userHome = realpathSync(mkdtempSync(join(tmpdir(), 'scarloop-user-')));
  const project = join(userHome, 'proj');
  mkdirSync(project);
  const { fetch } = scriptedFetch([[/\/pairings\/redeem$/, { status: 201, body: { deviceId: DEVICE } }], [/\/heartbeat$/, { status: 204 }]]);
  const opts = { home, keychain: fakeKeychain(), fetch, lines: ['C'.repeat(43)], now: () => 1_000_000, cwd: project, homeDir: userHome, sandboxBinary: null };
  await login({ api: 'https://api.example.test', workspace: WS }, makeDeps(opts));
  const m = model(script);
  const h = await startHarness(makeDeps({ ...opts, makeProvider: m.make }));
  const audit = async () => {
    const { privateKey } = await loadSignIn(makeDeps(opts));
    return verifyAudit(readFileSync(h.paths.audit, 'utf8'), publicKeyOf(privateKey).publicKeyPem);
  };
  // deps for `main` (the CLI commands), not pretty, with the same home.
  const cliDeps = () => ({ ...makeDeps(opts), version: 'test', pathEnv: '', fsOps: { realpath: realpathSync, isExecutable: () => false }, pretty: null, terminal: null });
  return { h, home, project, m, audit, cliDeps };
}

// A live run whose client can leave (the terminal closing): {events, leave(), ended}.
function openRun(socketPath, body) {
  const events = [];
  const payload = JSON.stringify({ ...body, stream: true });
  let buf = '';
  let resolveEnded;
  const ended = new Promise((r) => { resolveEnded = r; });
  const req = request({ socketPath, path: '/v1/agent-runs', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => { buf += c; let nl; while ((nl = buf.indexOf('\n')) >= 0) { try { events.push(JSON.parse(buf.slice(0, nl))); } catch { /* partial */ } buf = buf.slice(nl + 1); } });
    res.on('end', () => resolveEnded());
    res.on('error', () => resolveEnded());
  });
  req.on('error', () => resolveEnded());
  req.end(payload);
  return { events, leave: () => req.destroy(), ended };
}
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('timed out');
}
const sessionState = async (socket, id) => ((await harnessRequest(socket, 'GET', '/v1/sessions')).body.sessions ?? []).find((x) => x.id === id)?.state ?? null;
const firstWriteDone = (events) => events.some((e) => e.type === 'step' && e.tool === 'file.write' && e.state === 'VERIFIED');
const TWO_WRITES = [
  { calls: [['file.write', { path: 'a.txt', content: 'one' }]] },
  { wait: 400, calls: [['file.write', { path: 'b.txt', content: 'two' }]] },
  { text: 'Wrote both.' },
];

test('P1-a: a session task keeps running when its terminal closes: the next step is still gated and read back, the turn is saved by the harness, the audit stays whole', async (t) => {
  const c = await harness(TWO_WRITES);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const run = openRun(c.h.socketPath, { prompt: 'Earlier...\n\nNow: write a then b', task: 'write a then b', cwd: c.project, sessionId: id });
  await until(() => firstWriteDone(run.events));
  run.leave(); // the terminal closes mid-task
  await until(async () => (await sessionState(c.h.socketPath, id)) === 'idle');
  assert.equal(readFileSync(join(c.project, 'b.txt'), 'utf8'), 'two', 'the step after the terminal closed ran');
  assert.equal(c.m.calls(), 3, 'the model was asked for every turn, the last one included');
  // The harness saved the turn itself: what was typed (not the prompt with context), its outcome, its run id.
  const turns = sessionStore(c.home).load(id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].task, 'write a then b');
  assert.equal(turns[0].state, 'VERIFIED');
  assert.deepEqual(turns[0].steps.map((s) => `${s.tool}:${s.state}`), ['file.write:VERIFIED', 'file.write:VERIFIED']);
  assert.match(turns[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'an explicit UTC instant');
  // Both writes have a signed intent and a signed, read-back outcome naming their rule.
  const v = await c.audit();
  assert.equal(v.ok, true, v.error);
  const lines = readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // (an audit line's runId is the tool call's id; this harness ran only this task)
  const writes = lines.filter((l) => l.tool === 'file.write' && l.state === 'VERIFIED');
  assert.equal(writes.length, 2);
  for (const w of writes) {
    assert.ok(w.ruleId, 'names its rule');
    assert.match(w.readbackDigest, /^[0-9a-f]{64}$/);
    assert.ok(lines.some((l) => l.runId === w.runId && l.state === 'PENDING'), 'its signed intent came first');
  }
});

test('P1-b: a task WITHOUT a session keeps the old rule: its client leaving cancels it before the next step', async (t) => {
  const c = await harness(TWO_WRITES);
  t.after(() => c.h.stop());
  const run = openRun(c.h.socketPath, { prompt: 'write a then b', cwd: c.project });
  await until(() => firstWriteDone(run.events));
  run.leave();
  await until(async () => (await harnessRequest(c.h.socketPath, 'GET', '/v1/health')).body.inFlight === 0);
  assert.equal(existsSync(join(c.project, 'b.txt')), false);
  assert.equal((await c.audit()).ok, true);
});

test('P1-c: attach replays the steps so far, then streams the live ones to the end; the reattached client holds the cancel token; idle after', async (t) => {
  const c = await harness(TWO_WRITES);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const run = openRun(c.h.socketPath, { prompt: 'write a then b', task: 'write a then b', cwd: c.project, sessionId: id });
  await until(() => firstWriteDone(run.events));
  run.leave();
  const seen = [];
  const r = await harnessAttach(c.h.socketPath, id, (e) => seen.push(e));
  assert.equal(r.attached.state, 'running');
  assert.equal(r.attached.task, 'write a then b');
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'VERIFIED');
  assert.equal(r.body.sessionSaved, true, 'the harness saved the turn, so the client does not save it twice');
  assert.equal(seen[0].type, 'run');
  assert.match(seen[0].cancelToken, /^[0-9a-f-]{36}$/);
  const writes = seen.filter((e) => e.type === 'step' && e.tool === 'file.write' && e.state === 'VERIFIED').map((e) => e.label);
  assert.deepEqual(writes, ['a.txt', 'b.txt'], 'the step from before the attach (replayed) and the one after (live)');
  assert.match(seen.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /Wrote both\./);
  // Once ended the session is idle: attaching says so and ends at once.
  const again = await harnessAttach(c.h.socketPath, id, () => {});
  assert.equal(again.attached.state, 'idle');
  assert.equal(again.status, 0);
  // A session id that was never seen, and one that is not an id.
  assert.equal((await harnessAttach(c.h.socketPath, randomUUID(), () => {})).attached.state, 'unknown');
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/sessions/attach', { sessionId: '../x' })).status, 400);
});

test('P1-d: a reattached client can stop the task with the replayed token (Esc); one live task per session; a session run must be live', async (t) => {
  const c = await harness([...TWO_WRITES.slice(0, 1), { wait: 600, calls: [['file.write', { path: 'b.txt', content: 'two' }]] }, { text: 'x' }]);
  t.after(() => c.h.stop());
  const id = randomUUID();
  const run = openRun(c.h.socketPath, { prompt: 'write a then b', cwd: c.project, sessionId: id });
  await until(() => firstWriteDone(run.events));
  const busy = await harnessStream(c.h.socketPath, '/v1/agent-runs', { prompt: 'another', cwd: c.project, sessionId: id }, () => {});
  assert.equal(busy.status, 409);
  assert.equal((await harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs', { prompt: 'x', cwd: c.project, sessionId: randomUUID() })).status, 400);
  run.leave();
  let cancelled = null;
  const r = await harnessAttach(c.h.socketPath, id, (e) => {
    if (e.type === 'run' && !cancelled) cancelled = harnessRequest(c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: e.cancelToken });
  });
  assert.equal((await cancelled).status, 200);
  assert.equal(r.body.state, 'CANCELLED');
  assert.equal(existsSync(join(c.project, 'b.txt')), false, 'the step after the cancel never ran');
  assert.equal((await c.audit()).ok, true);
});

test('P1-e: scarloop agents lists running (no terminal), idle and saved sessions; scarloop attach (piped) prints the live steps and the outcome with its rule', async (t) => {
  const c = await harness(TWO_WRITES);
  t.after(() => c.h.stop());
  // An older saved session from an earlier harness.
  const store = sessionStore(c.home);
  const old = store.create();
  store.append(old, { at: '2026-11-10T08:00:00.000Z', task: 'an earlier task', state: 'VERIFIED', tokens: 3 });
  const id = randomUUID();
  const run = openRun(c.h.socketPath, { prompt: 'write a then b', task: 'write a then b', cwd: c.project, sessionId: id });
  await until(() => firstWriteDone(run.events));
  run.leave();
  await until(async () => (await harnessRequest(c.h.socketPath, 'GET', '/v1/sessions')).body.sessions[0]?.attached === 0);
  const listed = await main(['agents'], c.cliDeps());
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, new RegExp('running  ' + id.slice(0, 8) + '  .*1 step, no terminal +write a then b'));
  assert.match(listed.stdout, new RegExp('saved    ' + old.slice(0, 8) + '  2026-11-10 08:00 UTC, 1 task +an earlier task'));
  const d = c.cliDeps();
  const attached = await main(['attach', id.slice(0, 8)], d);
  assert.equal(attached.code, 0, attached.stderr);
  assert.match(d.printed.join(''), /attached to session .*\n {2}file\.write VERIFIED by \S+@\d+ +a\.txt\n {2}file\.write VERIFIED by \S+@\d+ +b\.txt\n/);
  assert.match(attached.stdout, /^run [0-9a-f-]{36}: VERIFIED\n {2}file\.write VERIFIED by \S+@\d+ read-back [0-9a-f]{64}\n/);
  const after = await main(['agents'], c.cliDeps());
  assert.match(after.stdout, new RegExp('idle +' + id.slice(0, 8) + '  last active '));
  assert.match((await main(['attach', id.slice(0, 8)], c.cliDeps())).stdout, /has no task running; 1 saved task\./);
  assert.equal((await main(['attach', 'ffffffff'], c.cliDeps())).code, 2);
});

test('P1-f: status shows the process and sessions; shutdown refuses while a task runs; --force cancels it, records its outcome and stops the harness', async (t) => {
  const c = await harness([...TWO_WRITES.slice(0, 1), { wait: 600, calls: [['file.write', { path: 'b.txt', content: 'two' }]] }, { text: 'x' }]);
  t.after(() => c.h.stop());
  const st = await main(['status'], c.cliDeps());
  assert.equal(st.code, 0);
  assert.match(st.stdout, new RegExp('running \\(READY\\)\\n {2}process ' + process.pid + ', up since 1970-01-01 00:16 UTC\\n {2}sessions: 0 running, 0 idle; work in flight: 0'));
  const id = randomUUID();
  const run = openRun(c.h.socketPath, { prompt: 'write a then b', task: 'write a then b', cwd: c.project, sessionId: id });
  await until(() => firstWriteDone(run.events));
  run.leave();
  const refused = await main(['shutdown'], c.cliDeps());
  assert.equal(refused.code, 12);
  assert.match(refused.stderr, new RegExp('not stopped: work is in flight[\\s\\S]*running ' + id.slice(0, 8) + '  write a then b'));
  assert.equal((await harnessRequest(c.h.socketPath, 'GET', '/v1/health')).status, 200, 'still running');
  const forced = await main(['shutdown', '--force'], c.cliDeps());
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /scarloop harness stopped; 1 running task\(s\) cancelled/);
  assert.equal(await c.h.done, 0);
  assert.equal(existsSync(c.h.paths.socket), false);
  assert.equal(existsSync(c.h.paths.pid), false, 'the pid file goes with the harness');
  assert.equal(existsSync(join(c.project, 'b.txt')), false, 'the cancelled task took no further step');
  // The cancelled task's turn is saved, and every intent in the audit has its outcome.
  assert.equal(sessionStore(c.home).load(id)[0].state, 'CANCELLED');
  const v = await c.audit();
  assert.equal(v.ok, true, v.error);
  const last = readFileSync(c.h.paths.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.notEqual(last.state, 'PENDING');
  const gone = await main(['status'], c.cliDeps());
  assert.equal(gone.code, 6);
  assert.equal(gone.stdout, 'scarloop harness: not running\n');
  assert.equal((await main(['shutdown'], c.cliDeps())).code, 6);
});

test('P1-g: doctor reports a stale socket, a stale pid file and open folder modes; --fix removes the stale files and makes the folders private; it never stops a process', async () => {
  const home = tempHome();
  const run = join(home, 'run');
  mkdirSync(run, { recursive: true });
  chmodSync(home, 0o755);
  // A socket file left by a harness that was killed (SIGKILL skips its cleanup).
  const sock = join(run, 'harness.sock');
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => child.stdout.once('data', r));
  const deadPid = child.pid;
  child.kill('SIGKILL');
  await new Promise((r) => child.once('close', r));
  assert.equal(statSync(sock).isSocket(), true);
  writeFileSync(join(run, 'harness.pid'), deadPid + '\n');
  const deps = { ...makeDeps({ home }), version: 'test', pathEnv: '', fsOps: { realpath: realpathSync, isExecutable: () => false }, sandboxBinary: '/opt/scarloop-sandbox' };
  const report = await main(['doctor'], deps);
  assert.equal(report.code, 1);
  assert.match(report.stdout, /harness: not running/);
  assert.match(report.stderr, /stale harness socket file/);
  assert.match(report.stderr, new RegExp('stale pid file names process ' + deadPid));
  assert.match(report.stderr, /can be read by others \(mode 755/);
  assert.equal(existsSync(sock), true, 'doctor without --fix changes nothing');
  const fixed = await main(['doctor', '--fix'], deps);
  assert.match(fixed.stdout, /fixed: removed the stale socket file\n {2}fixed: removed the stale pid file/);
  assert.match(fixed.stdout, /is private again \(was 755, now 700\)/);
  assert.equal(existsSync(sock), false);
  assert.equal(existsSync(join(run, 'harness.pid')), false);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  const clean = await main(['doctor'], deps);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /sandbox runner: found/);
  // A live process holding the pid file is reported, never stopped.
  writeFileSync(join(run, 'harness.pid'), process.pid + '\n');
  const live = await main(['doctor', '--fix'], deps);
  assert.match(live.stderr, new RegExp('process ' + process.pid + ' holds the pid file but its socket does not answer; doctor never stops a process'));
  assert.equal(existsSync(join(run, 'harness.pid')), true);
  // Without a sandbox runner it says so (commands are refused) and cannot fix it.
  assert.match((await main(['doctor'], { ...deps, sandboxBinary: null })).stderr, /sandbox runner is not installed/);
});

test('P1-h: the REPL rejoins a running task (attach on a terminal): it shows the task, the replayed and live steps and the outcome, then takes the next task', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (ch) => { text += ch; });
  const step = (label) => ({ type: 'step', tool: 'file.write', state: 'VERIFIED', label, ruleId: 'r', ruleVersion: 1 });
  const body = { runId: 'r1', state: 'VERIFIED', writable: true, answer: 'Wrote both.', sessionSaved: true, readCheck: null,
    runOutcome: { state: 'verified', effects: 2, verified: 2, unverified: 0, notDone: 0 },
    toolCalls: [{ tool: 'file.write', state: 'VERIFIED', ruleId: 'r', ruleVersion: 1 }, { tool: 'file.write', state: 'VERIFIED', ruleId: 'r', ruleVersion: 1 }] };
  const saved = [];
  const tasks = [];
  const done = startRepl({ input, output, mode: { color: false }, info: { version: 'v', workspace: 'w' }, audit: async () => ({ stdout: '' }),
    session: { id: randomUUID(), turns: [], save: (turn) => saved.push(turn) },
    runTask: async (p) => { tasks.push(p); return { status: 200, body: { ...body, sessionSaved: false } }; },
    reattach: { task: 'write a then b', start: async (onEvent) => { onEvent({ type: 'run', cancelToken: randomUUID() }); onEvent(step('a.txt')); onEvent({ type: 'gap', dropped: 3 }); onEvent(step('b.txt')); return { status: 200, body }; } } });
  await new Promise((r) => setTimeout(r, 50));
  input.write('next task\n');
  await new Promise((r) => setTimeout(r, 50));
  input.end();
  await done;
  assert.match(text, /› write a then b\n {2}rejoined: this task kept running in Scarloop while you were away\n/);
  assert.match(text, /✓ file\.write +a\.txt[\s\S]*… 3 earlier lines not kept[\s\S]*✓ file\.write +b\.txt/);
  assert.match(text, /Wrote both\./);
  assert.equal(saved.length, 1, 'the rejoined task was saved by the harness; only the next task is saved here');
  assert.match(tasks[0], /- write a then b\n\nNow: next task/, 'the rejoined task is context for the next one');
});

// The real binary and the real cloud pairing routes: `start --background` returns while the harness keeps running
// (the command that started it, standing in for the terminal, is gone); status, agents and shutdown reach it.
const BIN = fileURLToPath(new URL('../bin/scarloop.mjs', import.meta.url));
const FAKEBIN = fileURLToPath(new URL('./fixtures/fakebin', import.meta.url));
function cli(args, env, stdin = '') {
  const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (ch) => { out.stdout += ch; });
  child.stderr.on('data', (ch) => { out.stderr += ch; });
  if (stdin !== null) child.stdin.end(stdin);
  return { child, out, closed: new Promise((r) => child.once('close', (code) => r({ code, ...out }))) };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

