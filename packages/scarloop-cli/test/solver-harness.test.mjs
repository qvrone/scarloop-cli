// solver tools through the real harness: `scarloop_solve` posted as op:'tool' to a held ACP job (/v1/acp-jobs), as
// mcp-tools.test.mjs does for scarloop_run (MCP2-MCP5). The harness is real (gate, gated file.read, signed audit chain);
// the ACP agent is the fake adapter of acp-model-helpers.mjs; the solver runner is a FAKE injected through
// deps.solverDeps (no sandbox, no venv, no network). It reads the request.json the host wrote and answers a CP-SAT
// `optimal` plan for a two-person, two-shift rota with the pinned versions (src/solver/run.mjs PINS).
//
// Sabotage (each should turn the named case red; revert after):
//   readProjectInput (src/solver/read-input.mjs) reads the disk itself instead of readRange
//                                              -> S24 (the outside path / .env are read and the runner is called)
//   auditedSolve (src/solver/run.mjs) returns the answer when writeStep throws
//                                              -> S23 (the tool answer carries the plan and the status)
//   createSolverBudget (src/solver/run.mjs) skips the calls cap
//                                              -> S13 (the 21st solve runs)
import './temp-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { harnessRequest, harnessStream } from './front-helpers.mjs';
import { acpSetup, makeAdapter } from './acp-model-helpers.mjs';
import { toolAnswer } from '../src/mcp-tools-server.mjs';
import { PINS, describeStatus } from '../src/solver/run.mjs';
import { LOOK_ONLY_LINE } from '../src/solver/tool.mjs';

const JOBS = '/v1/acp-jobs';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const GOOD = { python: '3.13.2', ortools: PINS.ortools, 'z3-solver': PINS['z3-solver'] };

// ---- the project files: a two-person, two-shift rota (as test/solver-tool.test.mjs) ----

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

/** The facts file, the qsolve/1 model file and a secret-looking .env, as real files in the job's project folder. */
function writeProject(project) {
  mkdirSync(join(project, 'plan'), { recursive: true });
  writeFileSync(join(project, 'plan', 'facts.json'), FACTS_TEXT);
  writeFileSync(join(project, 'plan', 'model.json'), MODEL_TEXT);
  writeFileSync(join(project, '.env'), 'SECRET_TOKEN=planted-by-the-test\n');
}

// ---- the fake sandbox runner ----

/** What the script prints for one request: ann on tue, bo on mon (objective works(ann, mon) = 0). */
function rotaOut(req) {
  if (req.tool !== 'solve') return { ok: true, tool: req.tool, status: 'unknown' };
  const pick = (a) => (a[0] === 'ann' && a[1] === 'tue') || (a[0] === 'bo' && a[1] === 'mon');
  const values = Object.fromEntries(req.ground.vars.map((v) => [String(v.i), pick(v.args) ? 1 : 0]));
  return { ok: true, tool: 'solve', status: 'optimal', values, objective: 0 };
}

/** A sandbox-runner result (the shape runInSandbox resolves with). */
function runnerResult(stdout) {
  return {
    ok: true, exit_code: 0, signal: null, timed_out: false, duration_ms: 5, stdout, stderr: '',
    stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    files_changed: {}, sandbox: { platform: 'macos-sandbox-exec', landlock_abi: null, network_granted: false, memory_limit_enforced: false },
    error: null,
  };
}

/** Reads the request.json the host wrote into the run's folder and answers like the script; counts and keeps every call. */
function fakeRunner(answer = rotaOut) {
  const calls = [];
  const runner = async (request) => {
    const reqText = readFileSync(join(request.cwd, 'request.json'), 'utf8');
    const req = JSON.parse(reqText);
    const stdout = JSON.stringify({ request_sha256: sha(reqText), versions: GOOD, wall_s: 0.01, ...answer(req) });
    calls.push({ request, req, stdout });
    return runnerResult(stdout);
  };
  return { runner, calls };
}

// ---- a real harness with a held job (as jobSetup in mcp-tools.test.mjs) ----

async function jobSetup(t, { ms = 6000, solverDeps, extraDeps = {} } = {}) {
  const adapter = makeAdapter({ replies: [[{ do: 'wait', ms }]] });
  const secrets = new Map();
  const c = await acpSetup({
    adapter, env: { PATH: adapter.dir + delimiter + dirname(process.execPath) },
    deps: { acpJobMcp: ({ jobId, secret }) => { secrets.set(jobId, secret); return []; }, solverDeps, ...extraDeps },
  });
  t.after(() => c.stop());
  writeProject(c.project);
  const r = await harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'open', agent: 'claude', cwd: c.project }, 30_000);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const jobId = r.body.jobId;
  const secret = secrets.get(jobId);
  assert.match(secret, /^[0-9a-f]{64}$/, 'the spy saw the job secret');
  /** Starts a prompt; `ready` resolves once its run line arrived (the job's writer is set). */
  const prompt = () => {
    const events = [];
    let ready;
    const isReady = new Promise((res) => { ready = res; });
    const done = harnessStream(c.h.socketPath, JOBS, { op: 'prompt', jobId, text: 'work' }, (e) => { events.push(e); if (e.type === 'run') ready(); }, 120_000);
    return { events, done, ready: Promise.race([isReady, done]) };
  };
  const tool = (toolName, args) => harnessRequest(c.h.socketPath, 'POST', JOBS, { op: 'tool', jobId, secret, tool: toolName, args }, 60_000);
  return { c, jobId, secret, prompt, tool };
}

const available = (runner) => ({ available: true, runner, pythonBin: '/venv/bin/python', venvDir: '/venv', basePrefix: '/py' });
/** The ticks and the solver's own step lines of a prompt's stream, in order. */
const solverSeq = (events) => events.filter((e) => e.type === 'tick' || (e.type === 'step' && String(e.tool).startsWith('solver.')));


test('scarloop_solve through a held job: the answer holds the rule sentences, the status sentence and the look-only line; the stream carries tick, ONE solver step, tick', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;

  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, false, r.body.reason);
  const text = r.body.reason;
  assert.equal(typeof text, 'string');
  assert.match(text, /What was solved \(written by Scarloop from the model, not by the AI\):/);
  assert.match(text, /Rule one_per_shift: for every row of shift \(d\), exactly one of the works values/);
  assert.ok(text.includes(`Status: optimal. ${describeStatus('optimal', 'solve')}`), text);
  assert.ok(text.includes('works(ann, tue) is yes'), text);
  assert.ok(text.includes('works(bo, mon) is yes'), text);
  assert.equal(text.includes('works(ann, mon) is yes'), false);
  assert.ok(text.includes(LOOK_ONLY_LINE), text);
  assert.ok(text.includes(`plan/facts.json (sha256 ${sha(FACTS_TEXT)}`), 'the facts file the harness read, by its hash');
  const answer = toolAnswer(r.status, r.body);
  assert.notEqual(answer.isError, true);
  assert.equal(answer.content[0].text, text);

  assert.equal(fake.calls.length, 1, 'one sandboxed solve, no clash run');
  assert.equal(fake.calls[0].request.network, false);
  assert.equal(fake.calls[0].req.tool, 'solve');

  const done = await p.done;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const seq = solverSeq(p.events);
  assert.equal(seq.length, 3, JSON.stringify(seq));
  assert.deepEqual(seq[0], { type: 'tick', reason: 'before scarloop_solve' }, 'a tick comes before the step');
  const step = seq[1];
  assert.equal(step.type, 'step');
  assert.equal(step.tool, 'solver.solve');
  assert.equal(step.state, 'VERIFIED', JSON.stringify(step));
  assert.equal(step.ruleId, 'a42.solver');
  assert.equal(step.label, 'plan/facts.json');
  assert.match(step.auditDigest, /^[0-9a-f]{64}$/);
  assert.equal(step.readbackDigest, sha(fake.calls[0].stdout), 'the outcome is read back as the digest of what the solver printed');
  assert.deepEqual(seq[2], { type: 'tick', reason: 'after scarloop_solve' });
  // Any other step line of this prompt is one of the solver's gated reads of its inputs, nothing else.
  for (const e of p.events.filter((x) => x.type === 'step' && x !== step)) assert.equal(e.tool, 'file.read', JSON.stringify(e));
});


test('S24 (harness) a facts path outside the project (../x.json) and a secret-looking file (.env) are refused by the gated read; the runner is never called', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  for (const facts of ['../x.json', '.env']) {
    const r = await s.tool('scarloop_solve', { ...SOLVE_ARGS, facts });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.isError, true, `${facts}: ${r.body.reason}`);
    assert.match(r.body.reason, /^Scarloop refused this call \(READ_REFUSED\): /, facts);
    assert.doesNotMatch(r.body.reason, /SECRET_TOKEN|planted-by-the-test/, 'nothing of the secret file reaches the answer');
    assert.doesNotMatch(r.body.reason, /What was solved|Status:/, facts);
    assert.equal(toolAnswer(r.status, r.body).isError, true);
  }
  assert.equal(fake.calls.length, 0, 'the runner was never called');
  // M6b: each refused call is ONE signed DENIED line (nothing was solved: no intent, no outcome).
  const solverLines = s.c.audit().filter((l) => String(l.tool).startsWith('solver.'));
  assert.deepEqual(solverLines.map((l) => [l.state, l.decision, l.reason]), [['DENIED', 'deny', 'solver refused: READ_REFUSED'], ['DENIED', 'deny', 'solver refused: READ_REFUSED']]);
  assert.equal(s.c.verify().ok, true);

  await p.done;
  const seq = solverSeq(p.events);
  assert.deepEqual(seq.map((e) => (e.type === 'tick' ? e.reason : e.state)), ['before scarloop_solve', 'DENIED', 'after scarloop_solve', 'before scarloop_solve', 'DENIED', 'after scarloop_solve']);
  for (const e of seq.filter((x) => x.type === 'step')) assert.match(e.auditDigest, /^[0-9a-f]{64}$/, 'the step line carries the DENIED line\'s digest');
});


test('S23 (harness) after a solve the audit chain verifies and the solver intent line is IMMEDIATELY followed by its outcome line', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, false, r.body.reason);
  await p.done;

  const v = s.c.verify();
  assert.equal(v.ok, true, v.error);
  assert.equal(v.open, null, 'no intent is left without its outcome');
  const lines = s.c.audit();
  const solverLines = lines.filter((l) => l.tool === 'solver.solve');
  assert.equal(solverLines.length, 2, 'one intent and one outcome');
  const at = lines.findIndex((l) => l.tool === 'solver.solve' && l.state === 'PENDING');
  assert.ok(at >= 0, 'the intent line is there');
  const intent = lines[at];
  const outcome = lines[at + 1];
  assert.match(intent.reason, /^solver intent: /);
  assert.equal(outcome.tool, 'solver.solve', 'the line right after the intent is its outcome');
  assert.equal(outcome.runId, intent.runId);
  assert.equal(outcome.actionDigest, intent.actionDigest);
  assert.equal(outcome.ruleId, 'a42.solver');
  assert.equal(outcome.state, 'VERIFIED');
  assert.match(outcome.reason, /^solver outcome optimal/);
  assert.equal(outcome.readbackDigest, sha(fake.calls[0].stdout));
});

test('S23 (harness) when the solver step\'s audit append fails, the tool answer holds no plan and no status of the solve', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  // The audit is appended through deps.fsp (appendDurable: open 'a', appendFile, datasync). Only a line of the solver
  // step fails; every other line (the gated reads of the inputs) is written as usual.
  const failing = {
    ...fsp,
    open: async (...a) => {
      const fh = await fsp.open(...a);
      return new Proxy(fh, {
        get(target, key) {
          if (key === 'appendFile') {
            return async (data, ...rest) => {
              if (String(data).includes('"tool":"solver.solve"')) throw Object.assign(new Error('the disk is full (test)'), { code: 'ENOSPC' });
              return target.appendFile(data, ...rest);
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
  const s = await jobSetup(t, { solverDeps: available(fake.runner), extraDeps: { fsp: failing } });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, true, r.body.reason);
  assert.match(r.body.reason, /AUDIT_FAILED/);
  assert.match(r.body.reason, /withheld/);
  for (const bit of ['What was solved', 'Status:', 'optimal', 'Plan', 'works(', 'Rule ', 'Objective', LOOK_ONLY_LINE]) {
    assert.equal(r.body.reason.includes(bit), false, `the answer holds no "${bit}": ${r.body.reason}`);
  }
  assert.equal(fake.calls.length, 1, 'the solve ran; its answer is what is withheld');
  assert.deepEqual(s.c.audit().filter((l) => l.tool === 'solver.solve'), [], 'no solver line reached the file');
  const v = s.c.verify();
  assert.equal(v.ok, true, v.error);
  assert.equal(v.open, null, 'no intent was left half written');
  // The harness now refuses every later tool call until restart.
  const again = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(again.status, 503, JSON.stringify(again.body));
  assert.equal(again.body.code, 'AUDIT_UNAVAILABLE');
  assert.equal(fake.calls.length, 1, 'nothing more ran');
  await p.done;
});


test('S13 (harness) 20 solves of one job succeed and the 21st is refused with the budget message; the runner is not called for it', { timeout: 240_000 }, async (t) => {
  const fake = fakeRunner();
  // The prompt is held long enough for 21 calls, then cancelled (the fake agent ends on session/cancel).
  const s = await jobSetup(t, { ms: 120_000, solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  for (let i = 1; i <= 20; i += 1) {
    const r = await s.tool('scarloop_solve', SOLVE_ARGS);
    assert.equal(r.status, 200, `solve ${i}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.isError, false, `solve ${i}: ${r.body.reason}`);
    assert.match(r.body.reason, /Status: optimal\./, `solve ${i}`);
  }
  assert.equal(fake.calls.length, 20);
  const last = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.equal(last.body.isError, true);
  assert.match(last.body.reason, /^Scarloop refused this call \(BUDGET_CALLS\): This job has used all 20 solver calls; 0 solver call\(s\) and [\d.]+ solver-second\(s\) are left for this job\.$/);
  assert.doesNotMatch(last.body.reason, /Status:|works\(/);
  assert.equal(fake.calls.length, 20, 'the 21st call never reached the runner');
  // M6b: 20 intent and outcome pairs, and ONE DENIED line for the refused call.
  const solverLines = s.c.audit().filter((l) => l.tool === 'solver.solve');
  assert.equal(solverLines.length, 41);
  assert.deepEqual([solverLines.at(-1).state, solverLines.at(-1).reason], ['DENIED', 'solver refused: BUDGET_CALLS']);

  const token = p.events.find((e) => e.type === 'run')?.cancelToken;
  assert.equal(typeof token, 'string');
  const cancel = await harnessRequest(s.c.h.socketPath, 'POST', '/v1/agent-runs/cancel', { cancelToken: token }, 10_000);
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  await p.done;
});


test('S16 (harness) with deps.solverDeps.available=false the tool call answers isError naming the unavailability; the runner is never called', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: { available: false, why: 'no solver venv in this test', runner: fake.runner } });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, true);
  assert.equal(r.body.reason, 'the solver tools are not available: no solver venv in this test');
  assert.equal(toolAnswer(r.status, r.body).isError, true);
  const smt = await s.tool('scarloop_smt', { conditions: 'plan/model.json' });
  assert.equal(smt.body.isError, true);
  assert.match(smt.body.reason, /not available/);
  assert.equal(fake.calls.length, 0, 'the runner was never called');
  await p.done;
  // M6b: an unavailable solver is a refused call: tick, ONE DENIED step (its signed line's digest), tick, per call.
  const seq = solverSeq(p.events);
  assert.deepEqual(seq.map((e) => (e.type === 'tick' ? e.reason : e.state)), ['before scarloop_solve', 'DENIED', 'after scarloop_solve', 'before scarloop_smt', 'DENIED', 'after scarloop_smt']);
  for (const e of seq.filter((x) => x.type === 'step')) assert.match(e.auditDigest, /^[0-9a-f]{64}$/);
  const lines = s.c.audit().filter((l) => String(l.tool).startsWith('solver.'));
  assert.deepEqual(lines.map((l) => [l.tool, l.state, l.reason]), [['solver.solve', 'DENIED', 'solver refused: SOLVER_UNAVAILABLE'], ['solver.smt', 'DENIED', 'solver refused: SOLVER_UNAVAILABLE']]);
});


test('the harness answers 400 for a solver tool call with non-object args, and nothing runs', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  for (const args of [null, ['plan/facts.json', 'plan/model.json'], 'plan/facts.json', 7]) {
    for (const name of ['scarloop_solve', 'scarloop_smt']) {
      const r = await s.tool(name, args);
      assert.equal(r.status, 400, `${name} ${JSON.stringify(args)}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, 'BAD_REQUEST');
    }
  }
  assert.equal(fake.calls.length, 0);
  await p.done;
  assert.deepEqual(solverSeq(p.events), [], 'no tick and no solver step');
});


test('M1 (harness) the rules in plain words reach the person: ONE `solver` event on the job stream carries the rule sentences, and the whole answer is saved as <data>/solver-answers/<jobId>-<n>.json', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, false, r.body.reason);
  await p.done;

  const events = p.events.filter((e) => e.type === 'solver');
  assert.equal(events.length, 1, JSON.stringify(p.events));
  const e = events[0];
  assert.equal(e.tool, 'solver.solve');
  assert.equal(e.status, 'optimal');
  assert.equal(e.lookOnly, true);
  assert.ok(Array.isArray(e.rendered) && e.rendered.length > 0 && e.rendered.length <= 200, JSON.stringify(e.rendered));
  assert.ok(e.rendered.every((x) => typeof x === 'string' && x.length <= 600));
  assert.ok(e.rendered.some((x) => /Rule one_per_shift: for every row of shift \(d\), exactly one of the works values/.test(x)), JSON.stringify(e.rendered));
  assert.deepEqual(e.facts, { path: 'plan/facts.json', sha256: sha(FACTS_TEXT), origin: 'not_seen_written_in_this_job' });
  assert.equal(typeof e.modelHash, 'string');
  assert.ok(e.modelHash.length > 0);
  // The person sees the step, then the words, then the closing tick.
  const at = (pred) => p.events.findIndex(pred);
  const stepAt = at((x) => x.type === 'step' && x.tool === 'solver.solve');
  const wordsAt = at((x) => x.type === 'solver');
  const afterAt = at((x) => x.type === 'tick' && x.reason === 'after scarloop_solve');
  assert.ok(stepAt >= 0 && stepAt < wordsAt && wordsAt < afterAt, `step ${stepAt}, solver ${wordsAt}, tick ${afterAt}`);

  const dir = join(s.c.paths.dataDir, 'solver-answers');
  const file = join(dir, `${s.jobId}-1.json`);
  assert.ok(existsSync(file), 'the answer file was saved');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.text, r.body.reason, 'the saved text is the answer the agent got');
  assert.deepEqual(saved.rendered.sentences, e.rendered);
  assert.equal(saved.status, 'optimal');
  assert.ok(saved.answer && typeof saved.answer === 'object', 'the checked answer facts are saved');
  assert.deepEqual(saved.facts, e.facts);
});

test('M1b a stream client that does not know the type would drop it: harnessStream forwards \'solver\' events', { timeout: 30_000 }, async (t) => {
  // A tiny local server on a unix socket (no harness): it answers the stream with three JSON lines.
  const dir = mkdtempSync(join(tmpdir(), 'm1b-'));
  const socketPath = join(dir, 's.sock');
  const lines = [
    { type: 'solver', tool: 'solver.solve', rendered: ['x'] },
    { type: 'step', tool: 'solver.solve', state: 'VERIFIED' },
    { type: 'result', status: 200, body: { ok: true } },
  ];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    });
  });
  await new Promise((res) => server.listen(socketPath, res));
  t.after(() => new Promise((res) => server.close(() => res())));

  const events = [];
  const r = await harnessStream(socketPath, JOBS, { op: 'prompt' }, (e) => events.push(e), 10_000);
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.deepEqual(r.body, { ok: true });
  assert.deepEqual(events.map((e) => e.type), ['solver', 'step'], JSON.stringify(events));
  assert.deepEqual(events[0], lines[0], 'the solver event reaches onEvent whole');
});

test('M6a (harness) an infeasible verdict is signed UNCERTAIN (it cannot be checked by evaluation), never VERIFIED; the chain verifies', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner((req) => (req.tool === 'solve' ? { ok: true, tool: 'solve', status: 'infeasible' } : { ok: true, tool: req.tool, status: 'unknown' }));
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', SOLVE_ARGS);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, false, r.body.reason);
  assert.match(r.body.reason, /Status: infeasible\./);
  await p.done;

  const step = p.events.find((e) => e.type === 'step' && e.tool === 'solver.solve');
  assert.equal(step.state, 'UNCERTAIN', JSON.stringify(step));
  const lines = s.c.audit();
  const at = lines.findIndex((l) => l.tool === 'solver.solve' && l.state === 'PENDING');
  assert.ok(at >= 0);
  const outcome = lines[at + 1];
  assert.equal(outcome.tool, 'solver.solve');
  assert.equal(outcome.state, 'UNCERTAIN');
  assert.match(outcome.reason, /^solver outcome infeasible/);
  assert.equal(outcome.readbackDigest, sha(fake.calls[0].stdout), 'the digest of what the solver printed is still recorded');
  assert.equal(lines.filter((l) => l.tool === 'solver.solve' && l.state === 'VERIFIED').length, 0);
  const v = s.c.verify();
  assert.equal(v.ok, true, v.error);
  assert.equal(v.open, null);
});

test('M6b (harness) a call refused by validation writes ONE signed DENIED line ("solver refused: BAD_ARGS"); the step line carries its digest; nothing ran', { timeout: 120_000 }, async (t) => {
  const fake = fakeRunner();
  const s = await jobSetup(t, { solverDeps: available(fake.runner) });
  const p = s.prompt();
  await p.ready;
  const r = await s.tool('scarloop_solve', { facts: 'plan/facts.json' }); // no model
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isError, true);
  assert.match(r.body.reason, /^Scarloop refused this call \(BAD_ARGS\): /);
  await p.done;
  assert.equal(fake.calls.length, 0);
  const lines = s.c.audit().filter((l) => String(l.tool).startsWith('solver.'));
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.deepEqual([lines[0].tool, lines[0].state, lines[0].decision, lines[0].ruleId, lines[0].reason], ['solver.solve', 'DENIED', 'deny', 'a42.solver', 'solver refused: BAD_ARGS']);
  const seq = solverSeq(p.events);
  assert.deepEqual(seq.map((e) => (e.type === 'tick' ? e.reason : e.state)), ['before scarloop_solve', 'DENIED', 'after scarloop_solve']);
  assert.match(seq[1].auditDigest, /^[0-9a-f]{64}$/);
  assert.equal(p.events.filter((e) => e.type === 'solver').length, 0, 'a refusal has no rules to show');
  const v = s.c.verify();
  assert.equal(v.ok, true, v.error);
});
