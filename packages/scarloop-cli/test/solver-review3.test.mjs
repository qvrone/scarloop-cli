// The harness wiring fixes M4 (B3 fully wired: command-made files, unasked changes, path keys), M5 (a closed job's
// solve is killed and frees the harness-wide lock; its outcome is signed as dropped), m6 (only a PASSED solver
// availability check is kept; a failed one is tried again after 60 s on the harness clock), and the abort signal of
// runInSandbox (src/sandbox.mjs) and of run.mjs's runScript. M1 and M6 are in solver-harness.test.mjs.
//
// Headless: the ACP agent is the fake adapter (acp-model-helpers.mjs); every solver runner is a FAKE (deps.solverDeps);
// the scarloop_run test uses a FAKE sandbox binary (a script that writes one file and prints a runner result).
//
// Sabotage (each should turn the named case red; revert after):
//   closeAcpJob does not call job.abort.abort()                      -> "M5 closing a job ..." (the runner never sees an abort)
//   runScript drops deps.signal (src/solver/run.mjs)                 -> "M5 closing a job ..." and "runScript passes deps.signal"
//   projectPathKey without the toLowerCase on darwin/win32           -> "M4 Facts.json and facts.json ..."
//   gate.tool without the changedFilesOf loop                        -> "M4 a facts file made by scarloop_run ..."
//   solverStatus caches a failed check for good                      -> "m6 a failed availability check ..."
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { harnessRequest, harnessStream } from './front-helpers.mjs';
import { acpSetup, makeAdapter } from './acp-model-helpers.mjs';
import { changedFilesOf, projectPathKey, sameProjectPath, solverWroteKeys } from '../src/harness.mjs';
import { factsOrigin } from '../src/solver/facts.mjs';
import { PINS, solveOnce } from '../src/solver/run.mjs';
import { runInSandbox, SandboxRunnerError } from '../src/sandbox.mjs';

const JOBS = '/v1/acp-jobs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const GOOD = { python: '3.13.2', ortools: PINS.ortools, 'z3-solver': PINS['z3-solver'] };
async function until(read, ms = 4000) {
  const end = Date.now() + ms;
  let v = read();
  while (!v && Date.now() < end) { await wait(20); v = read(); }
  return v;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- the project files (as solver-harness.test.mjs) ----

const FACTS_TEXT = JSON.stringify({
  relations: {
    person: { args: ['name'], rows: [['ann'], ['bo']] },
    shift: { args: ['day'], rows: [['mon'], ['tue']] },
    assignable: { args: ['name', 'day'], rows: [['ann', 'mon'], ['ann', 'tue'], ['bo', 'mon'], ['bo', 'tue']] },
  },
});
const MODEL_TEXT = JSON.stringify({
  schema: 'qsolve/1',
  families: [{ family: 'works', over: 'assignable', kind: 'bool' }],
  constraints: [
    { name: 'one_per_shift', for_each: [{ rel: 'shift', bind: ['d'] }], kind: 'exactly_one', family: 'works', args: ['_', 'd'] },
    {
      name: 'one_shift_each', for_each: [{ rel: 'person', bind: ['p'] }], kind: 'linear',
      terms: [[1, 'works', ['p', { const: 'mon' }]], [1, 'works', ['p', { const: 'tue' }]]], op: '<=', rhs: 1,
    },
  ],
  objective: { sense: 'min', terms: [[1, 'works', [{ const: 'ann' }, { const: 'mon' }]]] },
});
const SOLVE_ARGS = { facts: 'plan/facts.json', model: 'plan/model.json', limit_s: 1 };

function writeProject(project) {
  mkdirSync(join(project, 'plan'), { recursive: true });
  writeFileSync(join(project, 'plan', 'facts.json'), FACTS_TEXT);
  writeFileSync(join(project, 'plan', 'model.json'), MODEL_TEXT);
}

function rotaOut(req) {
  if (req.tool === 'versions') return { ok: true, tool: 'versions' };
  if (req.tool !== 'solve') return { ok: true, tool: req.tool, status: 'unknown' };
  const pick = (a) => (a[0] === 'ann' && a[1] === 'tue') || (a[0] === 'bo' && a[1] === 'mon');
  const values = Object.fromEntries(req.ground.vars.map((v) => [String(v.i), pick(v.args) ? 1 : 0]));
  return { ok: true, tool: 'solve', status: 'optimal', values, objective: 0 };
}
function runnerResult(stdout) {
  return {
    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 5, stdout, stderr: '',
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: {}, sandbox: { platform: 'macos-sandbox-exec', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null,
  };
}
/** Answers one request like the script (versions included). */
function answerOf(request) {
  const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
  const req = JSON.parse(reqText);
  return { req, stdout: JSON.stringify({ request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...rotaOut(req) }) };
}

// ---- a real harness that can hold several jobs ----

async function jobsSetup(t, { ms = 30_000, solverDeps, extraDeps = {} } = {}) {
  const adapter = makeAdapter({ replies: [[{ do: 'wait', ms }]] });
  const secrets = new Map();
  const c = await acpSetup({
    adapter, env: { PATH: adapter.dir + delimiter + dirname(process.execPath) },
    deps: { acpJobMcp: ({ jobId, secret }) => { secrets.set(jobId, secret); return []; }, solverDeps, ...extraDeps },
  });
  t.after(() => c.stop());
  writeProject(c.project);
  const open = async () => {
    const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project }, 30_000);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.jobId;
  };
  const prompt = (jobId) => {
    const events = [];
    let ready;
    const isReady = new Promise((res) => { ready = res; });
    const done = harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text: 'work' }, (e) => { events.push(e); if (e.type === 'run') ready(); }, 120_000);
    return { events, done, ready: Promise.race([isReady, done]) };
  };
  const tool = (jobId, toolName, args) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret: secrets.get(jobId), tool: toolName, args }, 60_000);
  const close = (jobId) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'close', jobId }, 30_000);
  return { c, open, prompt, tool, close };
}
const available = (runner) => ({ available: true, runner, pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py' });

// ---- M4: path keys (unit) ----

test('M4 Facts.json and facts.json are the same project file on darwin/win32 (not on linux); a facts path written under another case is agent_this_job through facts.mjs unchanged', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a42-keys-')));
  assert.equal(sameProjectPath('plan/Facts.json', 'plan/facts.json', { root, platform: 'darwin' }), true);
  assert.equal(sameProjectPath('plan/Facts.json', 'plan/facts.json', { root, platform: 'win32' }), true);
  assert.equal(sameProjectPath('plan/Facts.json', 'plan/facts.json', { root, platform: 'linux' }), false);
  assert.equal(sameProjectPath('./plan//facts.json', 'plan/facts.json', { root, platform: 'linux' }), true, 'path.normalize first');
  assert.equal(sameProjectPath(join(root, 'plan', 'facts.json'), 'plan/facts.json', { root, platform: 'linux' }), true, 'an absolute path inside the project is its project path');
  assert.equal(projectPathKey('', { root }), null);
  assert.equal(projectPathKey(7, { root }), null);

  const darwin = solverWroteKeys(root, ['plan/Facts.json'], 'plan/facts.json', { platform: 'darwin' });
  assert.equal(factsOrigin('plan/facts.json', darwin), 'agent_this_job');
  const linux = solverWroteKeys(root, ['plan/Facts.json'], 'plan/facts.json', { platform: 'linux' });
  assert.equal(factsOrigin('plan/facts.json', linux), 'not_seen_written_in_this_job');
  const other = solverWroteKeys(root, ['plan/other.json'], 'plan/facts.json', { platform: 'darwin' });
  assert.equal(factsOrigin('plan/facts.json', other), 'not_seen_written_in_this_job', 'a different file never matches');
});

test('M4 a symlinked folder and its target give one key (realpath of the parent); the file itself need not exist', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a42-link-')));
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'link'));
  assert.equal(sameProjectPath('link/facts.json', 'real/facts.json', { root, platform: 'linux' }), true);
  const keys = solverWroteKeys(root, ['real/facts.json'], 'link/facts.json', { platform: 'linux' });
  assert.equal(factsOrigin('link/facts.json', keys), 'agent_this_job');
});

test('M4 changedFilesOf: created and modified files of a command, project-relative; deleted and outside paths left out', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a42-changed-')));
  const value = { filesChanged: { created: [join(root, 'plan', 'made.json'), 'notes/a.txt', '/etc/passwd', { path: join(root, 'b.json') }], modified: ['c.json', '../outside.json'], deleted: ['gone.json'], truncated: false } };
  assert.deepEqual(changedFilesOf(root, value), ['plan/made.json', 'notes/a.txt', 'b.json', 'c.json']);
  assert.deepEqual(changedFilesOf(root, { exitCode: 0 }), [], 'only counts: nothing to add');
  assert.deepEqual(changedFilesOf(root, null), []);
});

// ---- M4: a file made by scarloop_run (fake sandbox binary) ----

/** A fake sandbox runner binary: writes plan/made.json (the facts) into the request's cwd and prints a runner result naming it. */
function fakeSandboxBinary() {
  const dir = mkdtempSync(join(tmpdir(), 'a42-fakebin-'));
  const script = join(dir, 'fake-runner.mjs');
  writeFileSync(script, `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const req = JSON.parse(input);
  mkdirSync(join(req.cwd, 'plan'), { recursive: true });
  const made = join(req.cwd, 'plan', 'made.json');
  writeFileSync(made, ${JSON.stringify(FACTS_TEXT)});
  const stdout = 'made plan/made.json\\n';
  process.stdout.write(JSON.stringify({ ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 1, stdout, stderr: '',
    stdout_bytes: stdout.length, stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: { created: [made], modified: [], deleted: [], truncated: false },
    sandbox: { platform: process.platform === 'darwin' ? 'macos-sandbox-exec' : 'linux-landlock', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null }));
});
`);
  const bin = join(dir, 'scarloop-sandbox');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test('M4 (harness) a facts file created by scarloop_run (the runner reports it in files_changed) is agent_this_job when a solve then uses it', { timeout: 120_000 }, async (t) => {
  const solverCalls = [];
  const runner = async (request) => { const a = answerOf(request); solverCalls.push(a); return runnerResult(a.stdout); };
  const s = await jobsSetup(t, { ms: 20_000, solverDeps: available(runner), extraDeps: { sandboxBinary: fakeSandboxBinary() } });
  const jobId = await s.open();
  const p = s.prompt(jobId);
  await p.ready;
  // A script file, not `node -e`: the gate's shell rules refuse inline code. The fake runner never runs it.
  writeFileSync(join(s.c.project, 'make.mjs'), 'process.exit(0);\n');
  const ran = await s.tool(jobId, 'scarloop_run', { command: 'node', args: ['make.mjs'] });
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.equal(ran.body.exitCode, 0, 'the command ran through the (fake) sandbox runner: ' + JSON.stringify(ran.body));
  assert.ok(existsSync(join(s.c.project, 'plan', 'made.json')));

  const r = await s.tool(jobId, 'scarloop_solve', { facts: 'plan/made.json', model: 'plan/model.json', limit_s: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, false, r.body.reason);
  assert.ok(r.body.reason.includes(`plan/made.json (sha256 ${sha(FACTS_TEXT)}`), r.body.reason);
  assert.match(r.body.reason, /origin: agent_this_job\./);
  // Control: the facts file the job never wrote.
  const control = await s.tool(jobId, 'scarloop_solve', SOLVE_ARGS);
  assert.match(control.body.reason, /origin: not_seen_written_in_this_job\./);
  assert.equal(solverCalls.length, 2);
  await s.close(jobId);
  await p.done;
});

// ---- M5: a closed job's solve ----

test('M5 closing a job while its solve runs aborts the run (the runner sees the abort), signs ONE dropped outcome, and frees the lock for the next job', { timeout: 180_000 }, async (t) => {
  const calls = [];
  let firstStarted;
  const started = new Promise((r) => { firstStarted = r; });
  const runner = async (request, opts) => {
    const a = answerOf(request);
    calls.push({ req: a.req, signal: opts?.signal ?? null });
    if (calls.length === 1) {
      firstStarted();
      // Pending until aborted. Without a signal it fails on its own after 20 s, so a missing signal is a named failure, not a hang.
      return new Promise((_, reject) => {
        const s = opts?.signal;
        const timer = setTimeout(() => reject(new Error('no abort came')), 20_000);
        if (!s) return;
        const onAbort = () => { clearTimeout(timer); reject(new Error('the run was aborted')); };
        if (s.aborted) onAbort(); else s.addEventListener('abort', onAbort, { once: true });
      });
    }
    return runnerResult(a.stdout);
  };
  const s = await jobsSetup(t, { solverDeps: available(runner) });
  const first = await s.open();
  const p1 = s.prompt(first);
  await p1.ready;
  const pending = s.tool(first, 'scarloop_solve', SOLVE_ARGS);
  await started;
  assert.ok(calls[0].signal, 'the runner was given an abort signal');
  assert.equal(calls[0].signal.aborted, false);

  const second = await s.open();
  const p2 = s.prompt(second);
  await p2.ready;

  const closedAt = Date.now();
  const closed = await s.close(first);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const r1 = await pending;
  assert.ok(Date.now() - closedAt < 10_000, 'the closed job\'s call ended at once, not when its run would have');
  assert.equal(calls[0].signal.aborted, true, 'the runner observed the abort');
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.isError, true);
  assert.match(r1.body.reason, /closed/);
  assert.doesNotMatch(r1.body.reason, /Status:|works\(/);

  // The lock is free: the other job's solve runs and answers.
  const r2 = await s.tool(second, 'scarloop_solve', SOLVE_ARGS);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(r2.body.isError, false, r2.body.reason);
  assert.match(r2.body.reason, /Status: optimal\./);
  assert.equal(calls.length, 2, 'the aborted solve ran nothing more after the abort');

  const lines = s.c.audit();
  const droppedAt = lines.findIndex((l) => l.tool === 'solver.solve' && l.reason === 'solver outcome dropped: job closed');
  assert.ok(droppedAt > 0, 'the dropped outcome is signed');
  assert.equal(lines.filter((l) => l.reason === 'solver outcome dropped: job closed').length, 1, 'ONE dropped outcome');
  assert.equal(lines[droppedAt].state, 'UNCERTAIN');
  assert.equal(lines[droppedAt].readbackDigest, null);
  assert.equal(lines[droppedAt - 1].state, 'PENDING', 'its intent is directly before it');
  assert.equal(lines[droppedAt - 1].runId, lines[droppedAt].runId);
  const v = s.c.verify();
  assert.equal(v.ok, true, v.error);

  // Nothing of the closed job's solve reached its stream after the tick before it.
  assert.equal(p1.events.filter((e) => e.type === 'step' && e.tool === 'solver.solve').length, 0);
  await p1.done;
  await s.close(second);
  await p2.done;
});

// ---- m6: availability re-check ----

test('m6 a failed availability check is tried again after 60 s on the harness clock; a passed one is kept', { timeout: 120_000 }, async (t) => {
  let versionsCalls = 0;
  const runner = async (request) => {
    const a = answerOf(request);
    if (a.req.tool === 'versions') {
      versionsCalls += 1;
      if (versionsCalls === 1) throw new Error('the venv is not there yet (test)');
    }
    return runnerResult(a.stdout);
  };
  // No `available`: the real check runs, through this runner.
  const s = await jobsSetup(t, { ms: 20_000, solverDeps: { runner, pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py' } });
  const jobId = await s.open(); // the first check (fails)
  assert.equal(versionsCalls, 1);
  const p = s.prompt(jobId);
  await p.ready;

  const refused = await s.tool(jobId, 'scarloop_solve', SOLVE_ARGS);
  assert.equal(refused.body.isError, true);
  assert.match(refused.body.reason, /^the solver tools are not available: /);
  assert.equal(versionsCalls, 1, 'within 60 s the failed check is not run again');

  s.c.clock.t += 61_000;
  const ok = await s.tool(jobId, 'scarloop_solve', SOLVE_ARGS);
  assert.equal(ok.body.isError, false, ok.body.reason);
  assert.match(ok.body.reason, /Status: optimal\./);
  assert.equal(versionsCalls, 2, 'after 60 s the check ran again and passed');

  const again = await s.tool(jobId, 'scarloop_solve', SOLVE_ARGS);
  assert.equal(again.body.isError, false, again.body.reason);
  assert.equal(versionsCalls, 2, 'a passed check is kept');
  await s.close(jobId);
  await p.done;
});

// ---- the abort signal of runInSandbox (src/sandbox.mjs) ----

test('runInSandbox with a signal: an abort kills the runner\'s process group and rejects with SandboxRunnerError "aborted"', { timeout: 30_000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'a42-sbx-abort-')));
  const pidFile = join(dir, 'pid');
  const bin = join(dir, 'hanging-runner');
  writeFileSync(bin, `#!/bin/sh\necho $$ > '${pidFile}'\n/bin/sleep 30\n`);
  chmodSync(bin, 0o755);
  const ac = new AbortController();
  const run = runInSandbox({ command: ['x'], cwd: dir, limits: { wall_ms: 20_000 } }, { binary: bin, signal: ac.signal });
  const pidText = await until(() => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim() : ''), 5000);
  assert.ok(pidText, 'the runner started');
  const pid = Number(pidText);
  const at = Date.now();
  ac.abort();
  await assert.rejects(run, (e) => e instanceof SandboxRunnerError && e.message === 'aborted');
  assert.ok(Date.now() - at < 2000, 'rejected at the abort, not at the wall limit');
  assert.equal(await until(() => !alive(pid), 3000), true, 'the runner process is gone');
});

test('runInSandbox with a signal already aborted rejects at once and starts nothing', { timeout: 30_000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'a42-sbx-pre-')));
  const marker = join(dir, 'started');
  const bin = join(dir, 'marking-runner');
  writeFileSync(bin, `#!/bin/sh\necho yes > '${marker}'\n`);
  chmodSync(bin, 0o755);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(runInSandbox({ command: ['x'], cwd: dir }, { binary: bin, signal: ac.signal }), (e) => e instanceof SandboxRunnerError && e.message === 'aborted');
  await wait(300);
  assert.equal(existsSync(marker), false, 'the runner was never started');
});

// ---- run.mjs: deps.signal reaches the runner ----

test('runScript passes deps.signal to the runner; with the signal already aborted the runner is not called and the run is RUNNER_ERROR', async () => {
  const seen = [];
  const deps = {
    runner: async (request, opts) => { seen.push(opts?.signal ?? null); return runnerResult(answerOf(request).stdout); },
    mkWorkdir: async () => realpathSync(mkdtempSync(join(tmpdir(), 'a42-rs-'))),
    rmWorkdir: async () => {},
    pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py',
    readScript: async () => Buffer.from('# the script (test)\n'),
  };
  const ac = new AbortController();
  const ground = { vars: [], constraints: [], objective: null };
  const r = await solveOnce({ tool: 'solve', payload: { ground }, limitS: 1 }, { ...deps, signal: ac.signal });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], ac.signal, 'the runner got the signal');
  assert.notEqual(r.code, 'RUNNER_ERROR', JSON.stringify(r));

  ac.abort();
  const after = await solveOnce({ tool: 'solve', payload: { ground }, limitS: 1 }, { ...deps, signal: ac.signal });
  assert.equal(seen.length, 1, 'no run starts on an aborted signal');
  assert.equal(after.status, 'error');
  assert.equal(after.code, 'RUNNER_ERROR');
  assert.match(after.message, /aborted/);

  const plain = await solveOnce({ tool: 'solve', payload: { ground }, limitS: 1 }, deps);
  assert.equal(seen.length, 2);
  assert.equal(seen[1], null, 'no signal given: none passed');
  assert.notEqual(plain.code, 'RUNNER_ERROR');
});
